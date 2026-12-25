import assert from "node:assert/strict";
import { it } from "node:test";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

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
function okBody(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number, pattern?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error);
  if (pattern) assert.match(String(result.body.error), pattern);
}

const admin: SessionUser = { id: 1, email: "lots-admin@test", name: "Lots Admin", role: "ADMIN" };
const operator: SessionUser = { id: 2, email: "lots-op@test", name: "Lots Operator", role: "OPERATOR" };
const engineer: SessionUser = { id: 3, email: "lots-pe@test", name: "Lots Engineer", role: "PROJECT_ENGINEER" };
const D = (s: string) => new Date(`${s}T00:00:00.000Z`);

let db: TestDb;
let prisma: PrismaClient;
let lots: typeof import("../src/server/api/lots");
const ids = {} as Record<string, number>;

async function ledger(itemId: number, warehouseId: number, date: string, refType: string, refId: number | null, refNo: string, qtyIn: number, qtyOut: number) {
  const last = await prisma.stockLedger.findFirst({ where: { itemId, warehouseId }, orderBy: [{ date: "desc" }, { id: "desc" }] });
  const balance = Number(last?.balance ?? 0) + qtyIn - qtyOut;
  await prisma.stockLedger.create({ data: { itemId, warehouseId, date: D(date), refType, refId, refNo, qtyIn, qtyOut, balance } });
}

/** Every lot's cached qtyAvailable equals Σ qtyIn − Σ qtyOut of its movements. */
async function assertCacheMatches() {
  const all = await prisma.inventoryLot.findMany({ select: { id: true, lotNo: true, qtyAvailable: true } });
  for (const lot of all) {
    const agg = await prisma.lotMovement.aggregate({ where: { lotId: lot.id }, _sum: { qtyIn: true, qtyOut: true } });
    const sum = Math.round((Number(agg._sum.qtyIn ?? 0) - Number(agg._sum.qtyOut ?? 0)) * 1000) / 1000;
    assert.equal(Number(lot.qtyAvailable), sum, `cache of ${lot.lotNo}`);
  }
}

const lotOf = (lotNo: string) => prisma.inventoryLot.findFirstOrThrow({ where: { lotNo } });

async function setup(): Promise<void> {
  db = await setupPrismaTestDb();
  prisma = db.prisma;
  lots = await import("../src/server/api/lots");
  for (const code of ["WH-MAIN", "WH-RM", "WH-FG", "WH-BAY"]) ids[code] = (await prisma.warehouse.create({ data: { code, name: code } })).id;
  ids.supplier = (await prisma.party.create({ data: { code: "S-T1", name: "Deccan Steel Mills", type: "SUPPLIER" } })).id;
  ids.customer = (await prisma.party.create({ data: { code: "C-T1", name: "Sahyadri Pumps", type: "CUSTOMER" } })).id;
  const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
  const kg = await prisma.uom.create({ data: { code: "KG", name: "Kilogram" } });
  ids.rm = (await prisma.item.create({ data: { code: "RM-BAR", name: "SS304 bar", type: "RAW_MATERIAL", uomId: kg.id, lotTracked: true, qcRequired: true } })).id;
  ids.oil = (await prisma.item.create({ data: { code: "CON-OIL", name: "Cutting oil", type: "CONSUMABLE", uomId: kg.id, lotTracked: true, shelfLifeDays: 365 } })).id;
  ids.fg = (await prisma.item.create({ data: { code: "FG-VALVE", name: "Ball valve", type: "FINISHED", uomId: nos.id, lotTracked: true, serialTracked: true } })).id;
  ids.plain = (await prisma.item.create({ data: { code: "HW-NUT", name: "Hex nut", type: "RAW_MATERIAL", uomId: nos.id } })).id;
  ids.svc = (await prisma.item.create({ data: { code: "SV-FIT", name: "Fitting service", type: "SERVICE" } })).id;

  const grn = await prisma.gRN.create({
    data: {
      number: "GRN-26-00901", date: D("2026-11-01"), partyId: ids.supplier, status: "ACCEPTED",
      lines: { create: [
        { itemId: ids.rm, qty: 100, qtyAccepted: 100, rate: 210 },
        { itemId: ids.oil, qty: 30, qtyAccepted: 30, rate: 95 },
        { itemId: ids.plain, qty: 50, qtyAccepted: 50, rate: 2 },
      ] },
    },
    include: { lines: true },
  });
  ids.grn = grn.id;
  ids.rmLine = grn.lines.find((l) => l.itemId === ids.rm)!.id;
  ids.oilLine = grn.lines.find((l) => l.itemId === ids.oil)!.id;
  ids.plainLine = grn.lines.find((l) => l.itemId === ids.plain)!.id;
  await ledger(ids.rm, ids["WH-RM"], "2026-11-01", "GRN", grn.id, grn.number, 100, 0);
  await ledger(ids.oil, ids["WH-RM"], "2026-11-01", "GRN", grn.id, grn.number, 30, 0);
  const pending = await prisma.gRN.create({
    data: { number: "GRN-26-00902", date: D("2026-11-05"), partyId: ids.supplier, status: "PENDING", lines: { create: [{ itemId: ids.rm, qty: 10 }] } },
    include: { lines: true },
  });
  ids.pendingLine = pending.lines[0].id;
}

it("lot and serial traceability: receipt, QC release, FEFO allocation, genealogy, trace, reconciliation, RBAC", async (t) => {
  await setup();
  try {

    await t.test("receives lots for accepted GRN quantity only, with unique lot numbers and shelf-life dates", async () => {
      rejected(await call(lots.receiveLots({ grnLineId: ids.rmLine, lots: [{ qty: 60, supplierLotNo: "ht-1001" }, { qty: 50 }] }, admin)), 422, /only 100 KG were accepted/);
      rejected(await call(lots.receiveLots({ grnLineId: ids.pendingLine, lots: [{ qty: 5 }] }, admin)), 409, /accepted/);
      rejected(await call(lots.receiveLots({ grnLineId: ids.plainLine, lots: [{ qty: 5 }] }, admin)), 422, /not lot- or serial-tracked/);
      rejected(await call(lots.receiveLots({ grnLineId: ids.rmLine, lots: [{ qty: 0 }] }, admin)), 422, /greater than zero/);
      rejected(await call(lots.receiveLots({ grnLineId: ids.rmLine, lots: [{ qty: 5, mfgDate: "2026-11-05" }] }, admin)), 422, /mfg date cannot be after the receipt date/);

      const first = okBody(await call(lots.receiveLots({ grnLineId: ids.rmLine, lots: [{ qty: 60, supplierLotNo: "ht-1001", mfgDate: "2026-10-20" }] }, admin)));
      assert.equal(first.lots[0].lotNo, "LOT-261101-001");
      assert.equal(first.lots[0].status, "QUARANTINE", "qcRequired items start in quarantine");
      const rm1 = await lotOf("LOT-261101-001");
      assert.equal(rm1.supplierLotNo, "HT-1001");
      assert.equal(Number(rm1.qtyAvailable), 60);
      assert.equal(rm1.warehouseId, ids["WH-RM"], "warehouse read back from the GRN ledger row");
      assert.equal(rm1.partyId, ids.supplier);

      rejected(await call(lots.receiveLots({ grnLineId: ids.rmLine, lots: [{ qty: 40, lotNo: "lot-261101-001" }] }, admin)), 409, /already/);
      rejected(await call(lots.receiveLots({ grnLineId: ids.rmLine, lots: [{ qty: 10, lotNo: "HEAT-B" }, { qty: 10, lotNo: "heat-b" }] }, admin)), 422, /twice/);
      okBody(await call(lots.receiveLots({ grnLineId: ids.rmLine, lots: [{ qty: 40, lotNo: "HEAT-B" }] }, admin)));
      rejected(await call(lots.receiveLots({ grnLineId: ids.rmLine, lots: [{ qty: 1 }] }, admin)), 422, /100 KG already in lots/);

      // shelf life: needs an mfg or expiry date; expiry = mfg + 365 days
      rejected(await call(lots.receiveLots({ grnLineId: ids.oilLine, lots: [{ qty: 10 }] }, admin)), 422, /shelf life/);
      rejected(await call(lots.receiveLots({ grnLineId: ids.oilLine, lots: [{ qty: 10, mfgDate: "2026-06-01", expiryDate: "2026-05-01" }] }, admin)), 422, /after the mfg date/);
      const oil = okBody(await call(lots.receiveLots({
        grnLineId: ids.oilLine,
        lots: [
          { qty: 10, lotNo: "OIL-A", mfgDate: "2026-06-01" },
          { qty: 8, lotNo: "OIL-B", mfgDate: "2026-03-01" },
          { qty: 12, lotNo: "OIL-C", mfgDate: "2025-11-20" },
        ],
      }, admin)));
      assert.equal(oil.lots.length, 3);
      const oilA = await lotOf("OIL-A");
      assert.equal(oilA.expiryDate?.toISOString().slice(0, 10), "2027-06-01");
      assert.equal(oilA.status, "RELEASED", "items without QC start released");
      await assertCacheMatches();
    });

    await t.test("gates release on a passed quality check and enforces the status machine", async () => {
      const rm1 = await lotOf("LOT-261101-001");
      rejected(await call(lots.lotAction(rm1.id, "release", {}, admin)), 422, /passed quality check/);
      const fail = await prisma.qualityCheck.create({ data: { number: "QC-26-00901", date: D("2026-11-02"), refType: "GRN", refNo: "GRN-26-00901", grnId: ids.grn, result: "FAIL" } });
      rejected(await call(lots.lotAction(rm1.id, "release", { qualityCheckId: fail.id }, admin)), 422, /only a passed check/);
      const otherGrnQc = await prisma.qualityCheck.create({ data: { number: "QC-26-00902", date: D("2026-11-02"), refType: "GRN", refNo: "GRN-26-00902", result: "PASS" } });
      rejected(await call(lots.lotAction(rm1.id, "release", { qualityCheckId: otherGrnQc.id }, admin)), 422, /is not for GRN-26-00901/);
      const pass = await prisma.qualityCheck.create({ data: { number: "QC-26-00903", date: D("2026-11-03"), refType: "GRN", refNo: "GRN-26-00901", grnId: ids.grn, result: "PASS" } });
      const released = okBody(await call(lots.lotAction(rm1.id, "release", {}, admin)));
      assert.equal(released.status, "RELEASED");
      assert.equal((await lotOf("LOT-261101-001")).qualityCheckId, pass.id, "the passed check is linked to the lot");
      rejected(await call(lots.lotAction(rm1.id, "release", {}, admin)), 409, /only lots in quarantine/);

      // the integration hook releases the other quarantined lot of the same GRN
      const released2 = await prisma.$transaction((tx) => lots.releaseLotsForQualityCheck(tx, pass.id, admin));
      assert.deepEqual(released2, ["HEAT-B"]);

      rejected(await call(lots.lotAction(rm1.id, "hold", {}, admin)), 422, /reason/);
      okBody(await call(lots.lotAction(rm1.id, "hold", { reason: "MTC heat number mismatch" }, admin)));
      assert.equal((await lotOf("LOT-261101-001")).status, "ON_HOLD");
      rejected(await call(lots.lotAction(rm1.id, "hold", { reason: "again" }, admin)), 409);
      rejected(await call(lots.lotAction(rm1.id, "unhold", {}, admin)), 422, /reason/);
      okBody(await call(lots.lotAction(rm1.id, "unhold", { reason: "Supplier confirmed heat number" }, admin)));
      assert.equal((await lotOf("LOT-261101-001")).status, "RELEASED", "unhold returns to the status before the hold");

      const history = await prisma.lotMovement.findMany({ where: { lotId: rm1.id, refType: "STATUS" }, orderBy: { id: "asc" } });
      assert.deepEqual(history.map((h) => h.refNo), ["QUARANTINE>RELEASED", "RELEASED>ON_HOLD", "ON_HOLD>RELEASED"]);
      assert.ok(history.every((h) => Number(h.qtyIn) === 0 && Number(h.qtyOut) === 0));
      assert.ok(await prisma.auditLog.count({ where: { entity: "InventoryLot", entityId: rm1.id, action: "RELEASE" } }));
    });

    await t.test("allocates issue slips FEFO, blocks expired / quarantined lots and caps line and lot quantities", async () => {
      const slip = await prisma.issueSlip.create({
        data: {
          number: "IS-26-00901", date: D("2026-12-20"), warehouseId: ids["WH-RM"], bay: "BAY-02", status: "ISSUED",
          lines: { create: [{ itemId: ids.rm, qty: 30 }, { itemId: ids.oil, qty: 12 }, { itemId: ids.plain, qty: 5 }] },
        },
      });
      ids.slip = slip.id;
      await ledger(ids.rm, ids["WH-RM"], "2026-12-20", "ISSUE_SLIP_OUT", slip.id, slip.number, 0, 30);
      await ledger(ids.oil, ids["WH-RM"], "2026-12-20", "ISSUE_SLIP_OUT", slip.id, slip.number, 0, 12);

      const view = await lots.allocationView("ISSUE_SLIP", slip.id, admin);
      assert.equal(view.lines.length, 2, "only tracked lines are listed");
      const oilLine = view.lines.find((l) => l.itemCode === "CON-OIL")!;
      assert.deepEqual(oilLine.candidates.map((c) => c.lotNo), ["OIL-C", "OIL-B", "OIL-A"], "FEFO: earliest expiry first");
      assert.equal(oilLine.candidates[0].pickable, false, "expired lot is not pickable");
      assert.deepEqual(oilLine.candidates.map((c) => c.suggested), [0, 8, 4], "suggestion skips the expired lot");

      const oilC = await lotOf("OIL-C");
      const oilB = await lotOf("OIL-B");
      const oilA = await lotOf("OIL-A");
      const rm1 = await lotOf("LOT-261101-001");
      const rm2 = await lotOf("HEAT-B");
      rejected(await call(lots.allocateLots({ refType: "ISSUE_SLIP", refId: slip.id, lines: [{ itemId: ids.oil, lotId: oilC.id, qty: 2 }] }, admin)), 409, /expired/);
      rejected(await call(lots.allocateLots({ refType: "ISSUE_SLIP", refId: slip.id, lines: [{ itemId: ids.rm, lotId: rm1.id, qty: 31 }] }, admin)), 422, /exceed the line quantity 30/);
      rejected(await call(lots.allocateLots({ refType: "ISSUE_SLIP", refId: slip.id, lines: [{ itemId: ids.oil, lotId: oilB.id, qty: 9 }] }, admin)), 409, /only 8 available/);
      rejected(await call(lots.allocateLots({ refType: "ISSUE_SLIP", refId: slip.id, lines: [{ itemId: ids.plain, lotId: rm1.id, qty: 1 }] }, admin)), 422, /not a lot-tracked line/);
      rejected(await call(lots.allocateLots({ refType: "ISSUE_SLIP", refId: slip.id, lines: [{ itemId: ids.rm, lotId: rm1.id, qty: 5 }] }, engineer)), 403);

      // quarantined lot is blocked
      await prisma.inventoryLot.update({ where: { id: rm2.id }, data: { status: "QUARANTINE" } });
      rejected(await call(lots.allocateLots({ refType: "ISSUE_SLIP", refId: slip.id, lines: [{ itemId: ids.rm, lotId: rm2.id, qty: 5 }] }, admin)), 409, /quarantine/);
      await prisma.inventoryLot.update({ where: { id: rm2.id }, data: { status: "RELEASED" } });

      const done = okBody(await call(lots.allocateLots({
        refType: "ISSUE_SLIP", refId: slip.id,
        lines: [
          { itemId: ids.rm, lotId: rm1.id, qty: 25 }, { itemId: ids.rm, lotId: rm2.id, qty: 5 },
          { itemId: ids.oil, lotId: oilB.id, qty: 8 }, { itemId: ids.oil, lotId: oilA.id, qty: 4 },
        ],
      }, admin)));
      assert.equal(done.allocated, 42);
      rejected(await call(lots.allocateLots({ refType: "ISSUE_SLIP", refId: slip.id, lines: [{ itemId: ids.rm, lotId: rm2.id, qty: 1 }] }, admin)), 422, /30 KG already allocated/);
      assert.equal((await lotOf("OIL-B")).status, "CONSUMED", "a lot at zero is consumed");
      assert.equal(Number((await lotOf("LOT-261101-001")).qtyAvailable), 35);

      rejected(await call(lots.deallocateLots({ refType: "ISSUE_SLIP", refId: slip.id, lotId: oilB.id, qty: 2 }, admin)), 422, /reason/);
      rejected(await call(lots.deallocateLots({ refType: "ISSUE_SLIP", refId: slip.id, lotId: oilB.id, qty: 9, reason: "x" }, admin)), 422, /Only 8/);
      okBody(await call(lots.deallocateLots({ refType: "ISSUE_SLIP", refId: slip.id, lotId: oilB.id, qty: 2, reason: "Wrong drum picked" }, admin)));
      const backB = await lotOf("OIL-B");
      assert.equal(backB.status, "RELEASED", "stock back in a consumed lot releases it again");
      assert.equal(Number(backB.qtyAvailable), 2);
      const after = await lots.allocationDoc("ISSUE_SLIP", slip.id, admin);
      assert.equal(after.lines.find((l) => l.itemCode === "CON-OIL")!.remaining, 2);

      // a lot received after the document date offers nothing to it
      const early = await prisma.issueSlip.create({
        data: { number: "IS-26-00902", date: D("2026-10-15"), warehouseId: ids["WH-RM"], bay: "BAY-01", status: "ISSUED", lines: { create: [{ itemId: ids.rm, qty: 2 }] } },
      });
      rejected(await call(lots.allocateLots({ refType: "ISSUE_SLIP", refId: early.id, lines: [{ itemId: ids.rm, lotId: rm1.id, qty: 2 }] }, admin)), 409, /only 0 available/);
      await assertCacheMatches();
    });

    await t.test("records production output and consumed lots as genealogy, then serial dispatch and traces both ways", async () => {
      const batch = await prisma.productionBatch.create({
        data: {
          number: "PB-26-00901", date: D("2026-12-18"), itemId: ids.fg, status: "COMPLETED", qtyPlanned: 5, qtyProduced: 5,
          completedAt: D("2026-12-21"), finishedWarehouseId: ids["WH-FG"],
          materials: { create: [{ itemId: ids.rm, qtyPlanned: 20, qtyConsumed: 20, warehouseId: ids["WH-RM"] }] },
        },
      });
      await ledger(ids.fg, ids["WH-FG"], "2026-12-21", "PRODUCTION_IN", batch.id, batch.number, 5, 0);
      await ledger(ids.rm, ids["WH-RM"], "2026-12-21", "PRODUCTION_CONSUME", batch.id, batch.number, 0, 20);
      const rm1 = await lotOf("LOT-261101-001");
      const rm2 = await lotOf("HEAT-B");

      rejected(await call(lots.produceLots({ batchId: batch.id, output: { qty: 5, autoSerials: true }, consumed: [{ lotId: rm1.id, qty: 21 }] }, admin)), 422, /consumed 20 KG/);
      rejected(await call(lots.produceLots({ batchId: batch.id, output: { qty: 5, serialNos: ["V-1", "V-2"] } }, admin)), 422, /5 serial numbers/);
      rejected(await call(lots.produceLots({ batchId: batch.id, output: { qty: 5, serialNos: ["V-1", "V-2", "V-3", "V-4", "v-4"] } }, admin)), 422, /Duplicate serial/);
      rejected(await call(lots.produceLots({ batchId: batch.id, output: { qty: 6, autoSerials: true } }, admin)), 422, /produced 5/);
      rejected(await call(lots.produceLots({ batchId: batch.id, output: { qty: 5, autoSerials: true } }, operator)), 403);

      const made = okBody(await call(lots.produceLots({
        batchId: batch.id,
        output: { qty: 5, lotNo: "FGV-2612-01", serialNos: ["V-1", "V-2", "V-3", "V-4", "V-5"] },
        consumed: [{ lotId: rm1.id, qty: 15 }, { lotId: rm2.id, qty: 5 }],
      }, admin)));
      assert.equal(made.outputLot.lotNo, "FGV-2612-01");
      const fgLot = await lotOf("FGV-2612-01");
      assert.equal(fgLot.status, "RELEASED");
      assert.equal(fgLot.warehouseId, ids["WH-FG"]);
      assert.equal(fgLot.mfgDate?.toISOString().slice(0, 10), "2026-12-21", "mfg date defaults to the completion date");
      const edges = await prisma.lotGenealogy.findMany({ where: { childLotId: fgLot.id }, orderBy: { parentLotId: "asc" } });
      assert.deepEqual(edges.map((e) => [e.parentLotId, Number(e.qty)]), [[rm1.id, 15], [rm2.id, 5]]);
      rejected(await call(lots.produceLots({ batchId: batch.id, output: { qty: 1, autoSerials: true } }, admin)), 422, /already in lots/);
      rejected(await call(lots.produceLots({ batchId: batch.id, consumed: [{ lotId: rm1.id, qty: 1 }] }, admin)), 422, /20 KG already recorded/);

      // serial uniqueness per item on adjustments
      rejected(await call(lots.lotAction(fgLot.id, "adjust", { qty: 1, serialNos: ["V-2"], reason: "Found unit" }, admin)), 409, /already exist/);

      const dc = await prisma.dispatchChallan.create({
        data: { number: "DC-26-00901", date: D("2026-12-22"), partyId: ids.customer, status: "DISPATCHED", lines: { create: [{ itemId: ids.fg, qty: 3 }] } },
      });
      await ledger(ids.fg, ids["WH-FG"], "2026-12-22", "DISPATCH", dc.id, dc.number, 0, 3);
      rejected(await call(lots.allocateLots({ refType: "DISPATCH", refId: dc.id, lines: [{ itemId: ids.fg, lotId: fgLot.id, qty: 3 }] }, admin)), 422, /select 3 serial numbers/);
      const serials = await prisma.serialNumber.findMany({ where: { lotId: fgLot.id }, orderBy: { serialNo: "asc" } });
      okBody(await call(lots.allocateLots({
        refType: "DISPATCH", refId: dc.id, warrantyMonths: 12,
        lines: [{ itemId: ids.fg, lotId: fgLot.id, qty: 3, serialIds: serials.slice(0, 3).map((s) => s.id) }],
      }, admin)));
      const shipped = await prisma.serialNumber.findFirstOrThrow({ where: { serialNo: "V-1" } });
      assert.equal(shipped.status, "DISPATCHED");
      assert.equal(shipped.partyId, ids.customer);
      assert.equal(shipped.warehouseId, null);
      assert.equal(shipped.warrantyUntil?.toISOString().slice(0, 10), "2027-12-22");
      rejected(await call(lots.allocateLots({
        refType: "DISPATCH", refId: dc.id, lines: [{ itemId: ids.fg, lotId: fgLot.id, qty: 1, serialIds: [serials[3].id] }],
      }, admin)), 422, /exceed the line quantity 3/);
      const draft = await prisma.dispatchChallan.create({
        data: { number: "DC-26-00902", date: D("2026-12-23"), partyId: ids.customer, status: "DRAFT", lines: { create: [{ itemId: ids.fg, qty: 1 }] } },
      });
      rejected(await call(lots.allocateLots({ refType: "DISPATCH", refId: draft.id, lines: [{ itemId: ids.fg, lotId: fgLot.id, qty: 1, serialIds: [serials[3].id] }] }, admin)), 409, /draft/);

      // backward: FG lot → batch → consumed lots → GRN → supplier
      const back = await lots.traceLookup({ lot: "fgv-2612-01" });
      assert.equal(back.focus?.label, "FGV-2612-01");
      const prod = back.backward!.children.find((c) => c.kind === "PRODUCTION")!;
      assert.equal(prod.label, "PB-26-00901");
      assert.deepEqual(prod.children.map((c) => c.label).sort(), ["HEAT-B", "LOT-261101-001"]);
      const grnNode = prod.children[0].children.find((c) => c.kind === "GRN")!;
      assert.equal(grnNode.label, "GRN-26-00901");
      assert.equal(grnNode.children[0].kind, "SUPPLIER");
      assert.equal(grnNode.children[0].label, "Deccan Steel Mills");

      // forward: raw material lot → issue slip + production → FG lot → dispatch → customer
      const fwd = await lots.traceLookup({ q: "LOT-261101-001" });
      const kinds = fwd.forward!.children.map((c) => c.kind);
      assert.ok(kinds.includes("ISSUE_SLIP"), kinds.join(","));
      const usedIn = fwd.forward!.children.find((c) => c.kind === "PRODUCTION")!;
      const fgNode = usedIn.children.find((c) => c.kind === "LOT")!;
      assert.equal(fgNode.label, "FGV-2612-01");
      const dispatchNode = fgNode.children.find((c) => c.kind === "DISPATCH")!;
      assert.equal(dispatchNode.label, "DC-26-00901");
      assert.equal(dispatchNode.qty, 3);
      assert.equal(dispatchNode.children[0].label, "Sahyadri Pumps");

      // serial trace: backward to its lot, forward to the customer
      const sn = await lots.traceLookup({ serial: "V-1" });
      assert.equal(sn.focus?.kind, "SERIAL");
      assert.equal(sn.backward!.children[0].label, "FGV-2612-01");
      const snDispatch = sn.forward!.children.find((c) => c.kind === "DISPATCH")!;
      assert.equal(snDispatch.children[0].label, "Sahyadri Pumps");
      const fuzzy = await lots.traceLookup({ q: "LOT-2611" });
      assert.equal(fuzzy.exact, false);
      assert.ok(fuzzy.hits.some((h) => h.label === "LOT-261101-001"));
      assert.equal(fuzzy.focus, null);

      // recall: hold the raw material lot and everything made from it
      const recall = okBody(await call(lots.lotAction(rm1.id, "hold", { reason: "Supplier recall notice", downstream: true }, admin)));
      assert.deepEqual(recall.held.sort(), ["FGV-2612-01", "LOT-261101-001"]);
      assert.equal((await lotOf("FGV-2612-01")).status, "ON_HOLD");
      await assertCacheMatches();
    });

    await t.test("reconciles lots against the stock ledger and turns untracked stock into opening lots", async () => {
      await ledger(ids.oil, ids["WH-MAIN"], "2026-10-01", "OPENING", null, "SE-26-00001", 5, 0);
      const recon = await lots.lotReconciliation();
      const rmRow = recon.rows.find((r) => r.itemCode === "RM-BAR" && r.warehouseCode === "WH-RM")!;
      assert.equal(rmRow.ledgerQty, 50);
      assert.equal(rmRow.lotQty, 50);
      assert.equal(rmRow.state, "MATCHED");
      const oilMain = recon.rows.find((r) => r.itemCode === "CON-OIL" && r.warehouseCode === "WH-MAIN")!;
      assert.equal(oilMain.state, "UNTRACKED");
      assert.equal(oilMain.untracked, 5);

      rejected(await call(lots.openingLots({ itemId: ids.oil, warehouseId: ids["WH-MAIN"], date: "2026-10-01", lots: [{ qty: 6, mfgDate: "2026-09-01" }] }, admin)), 422, /Only 5 KG/);
      okBody(await call(lots.openingLots({ itemId: ids.oil, warehouseId: ids["WH-MAIN"], date: "2026-10-01", lots: [{ qty: 5, mfgDate: "2026-09-01" }] }, admin)));
      const again = await lots.lotReconciliation();
      assert.equal(again.rows.find((r) => r.itemCode === "CON-OIL" && r.warehouseCode === "WH-MAIN")!.state, "MATCHED");

      // adjust (lot overlay only) and transfer keep the cache equal to the movement sum
      const oilA = await lotOf("OIL-A");
      rejected(await call(lots.lotAction(oilA.id, "adjust", { qty: -1 }, admin)), 422, /reason/);
      okBody(await call(lots.lotAction(oilA.id, "adjust", { qty: -1, reason: "Spillage" }, admin)));
      okBody(await call(lots.lotAction(oilA.id, "transfer", { toWarehouseId: ids["WH-MAIN"], qty: 2, reason: "Moved to main store" }, admin)));
      const bal = await lots.warehouseBalances(prisma, [oilA.id]);
      assert.deepEqual(bal.get(oilA.id)?.map((b) => [b.warehouseId, b.qty]).sort(), [[ids["WH-MAIN"], 2], [ids["WH-RM"], 3]].sort());
      await assertCacheMatches();

      // expired lots: bulk mark, then they cannot be released
      const expired = await prisma.$transaction((tx) => lots.expireDueLotsTx(tx, admin));
      assert.ok(expired.lots.includes("OIL-C"));
      assert.equal((await lotOf("OIL-C")).status, "EXPIRED");

      // void is only allowed while the lot has nothing but its receipt
      rejected(await call(lots.lotAction(oilA.id, "void", { reason: "Entered twice" }, admin)), 409, /already has movements/);
      const opening = await lotOf("LOT-261001-001");
      rejected(await call(lots.lotAction(opening.id, "void", {}, admin)), 422, /reason/);
      okBody(await call(lots.lotAction(opening.id, "void", { reason: "Counted twice" }, admin)));
      assert.equal(await prisma.inventoryLot.count({ where: { id: opening.id } }), 0);
    });

    await t.test("guards tracking settings and route permissions", async () => {
      rejected(await call(lots.updateTracking(ids.svc, { lotTracked: true }, admin)), 422, /service item/);
      rejected(await call(lots.updateTracking(ids.rm, { lotTracked: false }, admin)), 409, /still hold stock/);
      rejected(await call(lots.updateTracking(ids.fg, { serialTracked: false }, admin)), 409, /still in stock/);
      rejected(await call(lots.updateTracking(ids.plain, { lotTracked: true }, operator)), 403);
      rejected(await call(lots.updateTracking(ids.plain, { shelfLifeDays: 0 }, admin)), 422, /shelfLifeDays/);
      const set = okBody(await call(lots.updateTracking(ids.plain, { lotTracked: true, shelfLifeDays: "" }, admin)));
      assert.equal(set.lotTracked, true);
      assert.equal(set.shelfLifeDays, null);

      rejected(await call(lots.receiveLots({ grnLineId: ids.rmLine, lots: [{ qty: 1 }] }, operator)), 403);

      const { lotsExt } = await import("../src/server/api/ext/lots");
      const perm = lotsExt.permission!;
      assert.deepEqual(perm("GET", ["lots"]), { kind: "module", module: "lots", action: "read" });
      assert.deepEqual(perm("GET", ["lots", "trace"]), { kind: "module", module: "lots", action: "read" });
      assert.deepEqual(perm("GET", ["lots", "12"]), { kind: "module", module: "lots", action: "read" });
      assert.deepEqual(perm("GET", ["serials"]), { kind: "module", module: "lots", action: "read" });
      assert.deepEqual(perm("GET", ["lot-movements"]), { kind: "module", module: "lots", action: "read" });
      assert.deepEqual(perm("POST", ["lots", "receive"]), { kind: "module", module: "lots", action: "write" });
      assert.deepEqual(perm("POST", ["lots", "12", "release"]), { kind: "module", module: "lots", action: "write" });
      assert.deepEqual(perm("PUT", ["lots", "settings", "4"]), { kind: "module", module: "lots", action: "write" });
      assert.equal(perm("POST", ["lots", "12", "explode"]), undefined);
      assert.equal(perm("DELETE", ["lots", "12"]), undefined);
      assert.equal(perm("GET", ["lots", "12", "x"]), undefined);
      assert.equal(perm("GET", ["serials", "abc"]), undefined);
      assert.equal(perm("GET", ["items"]), undefined, "routes of other modules are left alone");
    });
  } finally {
    await db.cleanup();
  }
});
