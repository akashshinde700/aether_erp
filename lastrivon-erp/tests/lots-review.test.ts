import assert from "node:assert/strict";
import { it } from "node:test";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { businessDay, todayISO } from "../src/lib/format";
import { dayStart, daysToExpiry, visibleHref } from "../src/lib/lots";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Review fixes of the lot / serial module: QC release scoped to the inspected item and source,
 * re-inspection before a rejected lot comes back, production consumption tied to the store it came
 * from, cancelled / returned documents giving their lots back (dated when the stock came back),
 * item-by-item pending work, partial lot edits, expiry fixes that keep a hold, collision-free auto
 * serials, IST day boundaries and permission-aware links.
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
function okBody(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number, pattern?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error);
  if (pattern) assert.match(String(result.body.error), pattern);
}

const admin: SessionUser = { id: 1, email: "lots-review-admin@test", name: "Review Admin", role: "ADMIN" };
const D = (s: string) => new Date(`${s}T00:00:00.000Z`);
const day = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null);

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
const passCheck = (number: string, date: Date, data: Record<string, unknown>) =>
  prisma.qualityCheck.create({ data: { number, date, result: "PASS", refType: "GRN", refNo: "", ...data } });

async function setup(): Promise<void> {
  db = await setupPrismaTestDb();
  prisma = db.prisma;
  lots = await import("../src/server/api/lots");
  for (const code of ["WH-MAIN", "WH-RM", "WH-FG", "WH-BAY"]) ids[code] = (await prisma.warehouse.create({ data: { code, name: code } })).id;
  ids.supplier = (await prisma.party.create({ data: { code: "S-R1", name: "Godavari Metals", type: "SUPPLIER" } })).id;
  ids.customer = (await prisma.party.create({ data: { code: "C-R1", name: "Krishna Valves", type: "CUSTOMER" } })).id;
  const kg = await prisma.uom.create({ data: { code: "KG", name: "Kilogram" } });
  const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
  ids.steel = (await prisma.itemCategory.create({ data: { name: "Stainless bar" } })).id;
  ids.brass = (await prisma.itemCategory.create({ data: { name: "Brass bar" } })).id;
  ids.rmA = (await prisma.item.create({ data: { code: "RM-A-SS", name: "SS316 bar", type: "RAW_MATERIAL", uomId: kg.id, lotTracked: true, qcRequired: true, categoryId: ids.steel } })).id;
  ids.rmB = (await prisma.item.create({ data: { code: "RM-B-BR", name: "Brass bar", type: "RAW_MATERIAL", uomId: kg.id, lotTracked: true, qcRequired: true, categoryId: ids.brass } })).id;
  ids.rmC = (await prisma.item.create({ data: { code: "RM-C-EN", name: "EN8 bar", type: "RAW_MATERIAL", uomId: kg.id, lotTracked: true } })).id;
  ids.fgQ = (await prisma.item.create({ data: { code: "FG-QC", name: "Inspected flange", type: "FINISHED", uomId: nos.id, lotTracked: true, qcRequired: true } })).id;
  ids.fgS = (await prisma.item.create({ data: { code: "FG-SER", name: "Serial pump", type: "FINISHED", uomId: nos.id, lotTracked: true, serialTracked: true } })).id;

  const grn = await prisma.gRN.create({
    data: {
      number: "GRN-26-00951", date: D("2026-11-01"), partyId: ids.supplier, status: "ACCEPTED",
      lines: { create: [
        { itemId: ids.rmA, qty: 50, qtyAccepted: 50, rate: 300 },
        { itemId: ids.rmB, qty: 40, qtyAccepted: 40, rate: 410 },
        { itemId: ids.rmC, qty: 60, qtyAccepted: 60, rate: 90 },
      ] },
    },
    include: { lines: true },
  });
  ids.grn = grn.id;
  for (const l of grn.lines) {
    ids[`line${l.itemId}`] = l.id;
    await ledger(l.itemId, ids["WH-RM"], "2026-11-01", "GRN", grn.id, grn.number, Number(l.qty), 0);
  }
}

it("lot module review fixes", async (t) => {
  await setup();
  try {

    await t.test("a passed check releases only the item its template inspected", async () => {
      okBody(await call(lots.receiveLots({ grnLineId: ids[`line${ids.rmA}`], lots: [{ qty: 50, lotNo: "A-1" }] }, admin)));
      okBody(await call(lots.receiveLots({ grnLineId: ids[`line${ids.rmB}`], lots: [{ qty: 40, lotNo: "B-1" }] }, admin)));
      okBody(await call(lots.receiveLots({ grnLineId: ids[`line${ids.rmC}`], lots: [{ qty: 60, lotNo: "C-1", supplierLotNo: "HT-C1", mfgDate: "2026-10-15" }] }, admin)));
      const a1 = await lotOf("A-1");
      const b1 = await lotOf("B-1");
      assert.equal(b1.status, "QUARANTINE");

      const tA = await prisma.qualityTemplate.create({ data: { code: "QT-RMA", name: "SS316 bar incoming", itemId: ids.rmA } });
      const qcA = await passCheck("QC-26-00951", D("2026-11-02"), { refNo: "GRN-26-00951", grnId: ids.grn, templateId: tA.id });
      ids.tA = tA.id;
      ids.qcA = qcA.id;

      rejected(await call(lots.lotAction(b1.id, "release", { qualityCheckId: qcA.id }, admin)), 422, /inspected another item \(template QT-RMA does not cover RM-B-BR\)/);
      rejected(await call(lots.lotAction(b1.id, "release", {}, admin)), 422, /needs a passed quality check/);
      assert.ok(!(await lots.lotQcOptions(b1.id)).some((q) => q.id === qcA.id), "the brass lot is not offered the SS316 check");
      assert.ok((await lots.lotQcOptions(a1.id)).some((q) => q.id === qcA.id));

      const released = await prisma.$transaction((tx) => lots.releaseLotsForQualityCheck(tx, qcA.id, admin));
      assert.deepEqual(released, ["A-1"]);
      assert.equal((await lotOf("B-1")).status, "QUARANTINE", "the other item of the GRN stays in quarantine");

      // a category template covers the items of its category
      const tB = await prisma.qualityTemplate.create({ data: { code: "QT-BRASS", name: "Brass incoming", categoryId: ids.brass } });
      const qcB = await passCheck("QC-26-00952", D("2026-11-02"), { refNo: "GRN-26-00951", grnId: ids.grn, templateId: tB.id });
      assert.deepEqual(await prisma.$transaction((tx) => lots.releaseLotsForQualityCheck(tx, qcB.id, admin)), ["B-1"]);
      assert.equal((await lotOf("B-1")).qualityCheckId, qcB.id);
      await assertCacheMatches();
    });

    await t.test("an incoming check of a job-work GRN does not release the jobcard's production lots", async () => {
      const jc = await prisma.jobcard.create({ data: { number: "JC-26-00951", date: D("2026-11-20"), itemDescription: "Inspected flange", qtyOrdered: 4, itemId: ids.fgQ } });
      const batch = await prisma.productionBatch.create({
        data: {
          number: "PB-26-00951", date: D("2026-11-25"), itemId: ids.fgQ, jobcardId: jc.id, status: "COMPLETED", qtyPlanned: 4, qtyProduced: 4,
          completedAt: D("2026-11-26"), finishedWarehouseId: ids["WH-FG"],
          materials: { create: [{ itemId: ids.rmC, qtyPlanned: 8, qtyConsumed: 8, warehouseId: ids["WH-RM"] }] },
        },
      });
      await ledger(ids.fgQ, ids["WH-FG"], "2026-11-26", "PRODUCTION_IN", batch.id, batch.number, 4, 0);
      okBody(await call(lots.produceLots({ batchId: batch.id, output: { qty: 4, lotNo: "FGQ-1" } }, admin)));
      const fg = await lotOf("FGQ-1");
      assert.equal(fg.status, "QUARANTINE");

      const jwGrn = await prisma.gRN.create({
        data: { number: "GRN-26-00952", date: D("2026-11-24"), partyId: ids.supplier, status: "ACCEPTED", lines: { create: [{ itemId: ids.rmC, qty: 1, qtyAccepted: 1 }] } },
      });
      const jwQc = await passCheck("QC-26-00953", D("2026-11-26"), { refNo: jwGrn.number, grnId: jwGrn.id, jobcardId: jc.id });
      assert.deepEqual(await prisma.$transaction((tx) => lots.releaseLotsForQualityCheck(tx, jwQc.id, admin)), []);
      rejected(await call(lots.lotAction(fg.id, "release", { qualityCheckId: jwQc.id }, admin)), 422, /is not for PB-26-00951/);
      rejected(await call(lots.lotAction(fg.id, "release", {}, admin)), 422, /needs a passed quality check/);

      const jcQc = await passCheck("QC-26-00954", D("2026-11-27"), { refType: "JOBCARD", refNo: jc.number, jobcardId: jc.id });
      const done = okBody(await call(lots.lotAction(fg.id, "release", { qualityCheckId: jcQc.id }, admin)));
      assert.equal(done.status, "RELEASED");
    });

    await t.test("a rejected lot comes back only on a new passed inspection", async () => {
      const a1 = await lotOf("A-1");
      assert.equal(a1.qualityCheckId, ids.qcA);
      okBody(await call(lots.lotAction(a1.id, "reject", { reason: "Customer complaint: surface cracks" }, admin)));
      rejected(await call(lots.lotAction(a1.id, "release", { qualityCheckId: ids.qcA }, admin)), 422, /not a re-inspection/);
      const older = await passCheck("QC-26-00955", D("2026-11-05"), { refNo: "GRN-26-00951", grnId: ids.grn, templateId: ids.tA });
      rejected(await call(lots.lotAction(a1.id, "release", { qualityCheckId: older.id }, admin)), 422, /not a re-inspection/);
      rejected(await call(lots.lotAction(a1.id, "release", {}, admin)), 422, /re-inspection/);
      const fresh = await passCheck("QC-26-00956", businessDay(), { refNo: "GRN-26-00951", grnId: ids.grn, templateId: ids.tA });
      const back = okBody(await call(lots.lotAction(a1.id, "release", { qualityCheckId: fresh.id }, admin)));
      assert.equal(back.status, "RELEASED");
      assert.equal((await lotOf("A-1")).qualityCheckId, fresh.id);
    });

    await t.test("production consumption leaves the store the batch consumed from, within that store's quantity", async () => {
      const batch = await prisma.productionBatch.create({
        data: {
          number: "PB-26-00952", date: D("2026-12-01"), itemId: ids.fgQ, status: "COMPLETED", qtyPlanned: 2, qtyProduced: 2,
          completedAt: D("2026-12-02"), finishedWarehouseId: ids["WH-FG"],
          materials: { create: [
            { itemId: ids.rmC, qtyPlanned: 5, qtyConsumed: 5, warehouseId: ids["WH-RM"] },
            { itemId: ids.rmC, qtyPlanned: 3, qtyConsumed: 3, warehouseId: ids["WH-BAY"] },
          ] },
        },
      });
      await ledger(ids.rmC, ids["WH-RM"], "2026-12-02", "PRODUCTION_CONSUME", batch.id, batch.number, 0, 5);
      await ledger(ids.rmC, ids["WH-BAY"], "2026-12-02", "PRODUCTION_CONSUME", batch.id, batch.number, 0, 3);
      const c1 = await lotOf("C-1");
      // the panel offers one row per consumption store, each with candidates held in that store
      const rowsOf = async () => (await lots.productionLotView(batch.id, admin))!.materials.filter((m) => m.itemId === ids.rmC);
      const before = await rowsOf();
      assert.deepEqual(before.map((m) => [m.key, m.warehouseCode, m.consumed, m.recorded, m.remaining]), [
        [`${ids.rmC}:${ids["WH-RM"]}`, "WH-RM", 5, 0, 5],
        [`${ids.rmC}:${ids["WH-BAY"]}`, "WH-BAY", 3, 0, 3],
      ]);
      assert.deepEqual(before[0].candidates.filter((c) => c.suggested > 0).map((c) => [c.lotNo, c.suggested]), [["C-1", 5]]);
      assert.equal(before[1].candidates.reduce((s, c) => s + c.suggested, 0), 0, "nothing held in WH-BAY to suggest");
      rejected(await call(lots.produceLots({ batchId: batch.id, consumed: [{ lotId: c1.id, qty: 1, warehouseId: ids["WH-MAIN"] }] }, admin)), 422,
        /PB-26-00952 consumed RM-C-EN from WH-RM, WH-BAY, not WH-MAIN/);
      rejected(await call(lots.produceLots({ batchId: batch.id, consumed: [{ lotId: c1.id, qty: 6, warehouseId: ids["WH-RM"] }] }, admin)), 422,
        /consumed 5 KG from WH-RM \(0 KG already recorded\)/);
      rejected(await call(lots.produceLots({ batchId: batch.id, consumed: [{ lotId: c1.id, qty: 2, warehouseId: ids["WH-BAY"] }] }, admin)), 409, /only 0 available in WH-BAY/);
      okBody(await call(lots.produceLots({ batchId: batch.id, consumed: [{ lotId: c1.id, qty: 5 }] }, admin)));
      const move = await prisma.lotMovement.findFirstOrThrow({ where: { lotId: c1.id, refType: "PRODUCTION_CONSUME", refId: batch.id } });
      assert.equal(move.warehouseId, ids["WH-RM"], "defaults to the material line's store");
      assert.equal(Number((await lotOf("C-1")).qtyAvailable), 55);
      const after = await rowsOf();
      assert.deepEqual(after.map((m) => [m.warehouseCode, m.recorded, m.remaining, m.lots.map((l) => l.lotNo)]), [
        ["WH-RM", 5, 0, ["C-1"]],
        ["WH-BAY", 0, 3, []],
      ], "each store row counts only the lots taken from that store");
      await assertCacheMatches();
    });

    await t.test("a cancelled dispatch owes its lots back; the return is dated when the stock came back", async () => {
      await ledger(ids.fgS, ids["WH-FG"], "2026-11-01", "OPENING", null, "SE-26-00951", 5, 0);
      okBody(await call(lots.openingLots({
        itemId: ids.fgS, warehouseId: ids["WH-FG"], date: "2026-11-01",
        lots: [{ qty: 5, lotNo: "FGS-1", serialNos: ["P-01", "P-02", "P-03", "P-04", "P-05"] }],
      }, admin)));
      const fgs = await lotOf("FGS-1");
      const c1 = await lotOf("C-1");
      const dc = await prisma.dispatchChallan.create({
        data: {
          number: "DC-26-00951", date: D("2026-12-10"), partyId: ids.customer, status: "DISPATCHED",
          lines: { create: [{ itemId: ids.fgS, qty: 2, warehouseId: ids["WH-FG"] }, { itemId: ids.rmC, qty: 4, warehouseId: ids["WH-RM"] }] },
        },
      });
      await ledger(ids.fgS, ids["WH-FG"], "2026-12-10", "DISPATCH", dc.id, dc.number, 0, 2);
      await ledger(ids.rmC, ids["WH-RM"], "2026-12-10", "DISPATCH", dc.id, dc.number, 0, 4);
      const picked = await prisma.serialNumber.findMany({ where: { lotId: fgs.id, serialNo: { in: ["P-01", "P-02"] } }, orderBy: { serialNo: "asc" } });
      okBody(await call(lots.allocateLots({
        refType: "DISPATCH", refId: dc.id,
        lines: [{ itemId: ids.fgS, lotId: fgs.id, qty: 2, serialIds: picked.map((s) => s.id) }, { itemId: ids.rmC, lotId: c1.id, qty: 4 }],
      }, admin)));
      assert.equal(((await lots.pendingLotWork(admin)).allocations.find((a) => a.refNo === dc.number)), undefined, "fully allocated");

      // the dispatch is cancelled: stock comes back on 15 Dec
      await prisma.dispatchChallan.update({ where: { id: dc.id }, data: { status: "CANCELLED" } });
      await ledger(ids.fgS, ids["WH-FG"], "2026-12-15", "DISPATCH_CANCEL", dc.id, dc.number, 2, 0);
      await ledger(ids.rmC, ids["WH-RM"], "2026-12-15", "DISPATCH_CANCEL", dc.id, dc.number, 4, 0);
      const doc = await lots.allocationDoc("DISPATCH", dc.id, admin);
      assert.equal(doc.allocatable, false);
      assert.match(String(doc.blockedReason), /cancelled; return any lots/);
      const fgLine = doc.lines.find((l) => l.itemId === ids.fgS)!;
      assert.deepEqual([fgLine.required, fgLine.allocated, fgLine.over, fgLine.remaining], [0, 2, 2, 0], "nothing is needed any more: the allocation is over");
      const owed = (await lots.pendingLotWork(admin)).allocations.find((a) => a.refNo === dc.number);
      assert.ok(owed, "the cancelled dispatch is in the work list");
      assert.deepEqual([owed.status, owed.over, owed.remaining], ["CANCELLED", 6, 0]);
      rejected(await call(lots.allocateLots({ refType: "DISPATCH", refId: dc.id, lines: [{ itemId: ids.rmC, lotId: c1.id, qty: 1 }] }, admin)), 409, /cancelled/);

      rejected(await call(lots.deallocateLots({ refType: "DISPATCH", refId: dc.id, lotId: c1.id, qty: 4, reason: "Dispatch cancelled", date: "2026-12-01" }, admin)), 422, /before DC-26-00951/);
      rejected(await call(lots.deallocateLots({ refType: "DISPATCH", refId: dc.id, lotId: c1.id, qty: 4, reason: "Dispatch cancelled", date: "2099-01-01" }, admin)), 422, /future/);
      const back = okBody(await call(lots.deallocateLots({ refType: "DISPATCH", refId: dc.id, lotId: c1.id, qty: 4, reason: "Dispatch cancelled" }, admin)));
      assert.equal(day(back.date), "2026-12-15", "defaults to the day the stock ledger took the stock back");
      const inRow = await prisma.lotMovement.findFirstOrThrow({ where: { lotId: c1.id, refType: "DISPATCH", qtyIn: { gt: 0 } } });
      assert.equal(day(inRow.date), "2026-12-15");
      okBody(await call(lots.deallocateLots({
        refType: "DISPATCH", refId: dc.id, lotId: fgs.id, qty: 2, serialIds: picked.map((s) => s.id), reason: "Dispatch cancelled", date: "2026-12-16",
      }, admin)));
      const p1 = await prisma.serialNumber.findFirstOrThrow({ where: { serialNo: "P-01" } });
      assert.deepEqual([p1.status, p1.warehouseId, p1.partyId], ["IN_STOCK", ids["WH-FG"], null]);
      assert.equal((await lots.pendingLotWork(admin)).allocations.find((a) => a.refNo === dc.number), undefined, "nothing left to return");
      const recon = await lots.lotReconciliation();
      assert.equal(recon.rows.find((r) => r.itemCode === "FG-SER" && r.warehouseCode === "WH-FG")!.state, "MATCHED");
      await assertCacheMatches();
    });

    await t.test("pending work compares item by item, and a returned challan line defaults its lot return to the return date", async () => {
      const c1 = await lotOf("C-1");
      const dlc = await prisma.deliveryChallan.create({
        data: {
          number: "DLC-26-00951", date: D("2026-12-12"), partyId: ids.customer, status: "ISSUED", warehouseId: ids["WH-RM"],
          lines: { create: [{ itemId: ids.rmC, description: "EN8 bar", qty: 4 }, { itemId: ids.rmB, description: "Brass bar", qty: 3 }] },
        },
        include: { lines: true },
      });
      await ledger(ids.rmC, ids["WH-RM"], "2026-12-12", "DLC", dlc.id, dlc.number, 0, 4);
      await ledger(ids.rmB, ids["WH-RM"], "2026-12-12", "DLC", dlc.id, dlc.number, 0, 3);
      okBody(await call(lots.allocateLots({ refType: "DLC", refId: dlc.id, lines: [{ itemId: ids.rmC, lotId: c1.id, qty: 4 }] }, admin)));
      let row = (await lots.pendingLotWork(admin)).allocations.find((a) => a.refNo === dlc.number)!;
      assert.deepEqual([row.required, row.allocated, row.remaining, row.over], [7, 4, 3, 0]);

      // the EN8 bar comes back on 14 Dec; the brass bar is still unallocated
      const enLine = dlc.lines.find((l) => l.itemId === ids.rmC)!;
      await prisma.deliveryChallanLine.update({ where: { id: enLine.id }, data: { returnedQty: 4 } });
      await prisma.deliveryChallan.update({ where: { id: dlc.id }, data: { status: "PARTIALLY_RETURNED" } });
      await ledger(ids.rmC, ids["WH-RM"], "2026-12-14", "DLR", dlc.id, "DLR-26-00951", 4, 0);
      row = (await lots.pendingLotWork(admin)).allocations.find((a) => a.refNo === dlc.number)!;
      assert.deepEqual([row.remaining, row.over], [3, 4], "4 over on one item does not hide 3 missing on another");
      assert.deepEqual(row.items.sort(), ["RM-B-BR", "RM-C-EN"]);
      const back = okBody(await call(lots.deallocateLots({ refType: "DLC", refId: dlc.id, lotId: c1.id, qty: 4, reason: "Returned by customer" }, admin)));
      assert.equal(day(back.date), "2026-12-14");
      await assertCacheMatches();
    });

    await t.test("lot edits change only the fields sent, and an expiry fix keeps a hold", async () => {
      const c1 = await lotOf("C-1");
      okBody(await call(lots.updateLot(c1.id, { remarks: "Rack R3" }, admin)));
      let after = await lotOf("C-1");
      assert.deepEqual([after.supplierLotNo, day(after.mfgDate), after.remarks], ["HT-C1", "2026-10-15", "Rack R3"]);
      okBody(await call(lots.updateLot(c1.id, { supplierLotNo: null }, admin)));
      after = await lotOf("C-1");
      assert.deepEqual([after.supplierLotNo, day(after.mfgDate), after.remarks], [null, "2026-10-15", "Rack R3"]);
      rejected(await call(lots.updateLot(c1.id, {}, admin)), 422, /at least one/);

      await ledger(ids.rmC, ids["WH-MAIN"], "2026-11-01", "OPENING", null, "SE-26-00952", 10, 0);
      okBody(await call(lots.openingLots({ itemId: ids.rmC, warehouseId: ids["WH-MAIN"], date: "2026-11-01", lots: [{ qty: 10, lotNo: "C-OLD", expiryDate: "2026-11-30" }] }, admin)));
      const old = await lotOf("C-OLD");
      okBody(await call(lots.lotAction(old.id, "hold", { reason: "Rust spots" }, admin)));
      const expired = await prisma.$transaction((tx) => lots.expireDueLotsTx(tx, admin));
      assert.deepEqual(expired.lots, ["C-OLD"]);
      okBody(await call(lots.updateLot(old.id, { expiryDate: "2099-12-31" }, admin)));
      const fixed = await lotOf("C-OLD");
      assert.deepEqual([fixed.status, fixed.holdReason, day(fixed.expiryDate)], ["ON_HOLD", "Rust spots", "2099-12-31"], "the hold is not lifted by a date fix");
      const history = await prisma.lotMovement.findMany({ where: { lotId: old.id, refType: "STATUS" }, orderBy: { id: "asc" } });
      assert.deepEqual(history.map((h) => h.refNo), ["RELEASED>ON_HOLD", "ON_HOLD>EXPIRED", "EXPIRED>ON_HOLD"]);
    });

    await t.test("auto serial numbers skip numbers typed in by hand", async () => {
      const yy = todayISO().slice(2, 4);
      await ledger(ids.fgS, ids["WH-MAIN"], "2026-11-01", "OPENING", null, "SE-26-00953", 5, 0);
      okBody(await call(lots.openingLots({
        itemId: ids.fgS, warehouseId: ids["WH-MAIN"], date: "2026-11-01", lots: [{ qty: 2, lotNo: "FGS-M1", serialNos: [`SN-${yy}-00001`, `SN-${yy}-00002`] }],
      }, admin)));
      okBody(await call(lots.openingLots({ itemId: ids.fgS, warehouseId: ids["WH-MAIN"], date: "2026-11-01", lots: [{ qty: 3, lotNo: "FGS-M2", autoSerials: true }] }, admin)));
      const m2 = await lotOf("FGS-M2");
      const serials = await prisma.serialNumber.findMany({ where: { lotId: m2.id }, orderBy: { serialNo: "asc" } });
      assert.deepEqual(serials.map((s) => s.serialNo), [`SN-${yy}-00003`, `SN-${yy}-00004`, `SN-${yy}-00005`]);
      await assertCacheMatches();
    });

    await t.test("day boundaries follow the IST business day", () => {
      assert.equal(dayStart(new Date("2026-12-24T20:00:00.000Z")).toISOString(), "2026-12-25T00:00:00.000Z", "01:30 IST on the 25th");
      assert.equal(dayStart(new Date("2026-12-24T18:29:59.000Z")).toISOString(), "2026-12-24T00:00:00.000Z", "23:59 IST on the 24th");
      assert.equal(dayStart(D("2026-12-24")).toISOString(), "2026-12-24T00:00:00.000Z", "date-only values are unchanged");
      assert.equal(dayStart("2026-12-24").toISOString(), "2026-12-24T00:00:00.000Z");
      assert.equal(daysToExpiry(D("2026-12-25"), new Date("2026-12-24T19:00:00.000Z")), 0, "after midnight IST the lot expires today");
      assert.equal(daysToExpiry("not a date", new Date()), null);
    });

    await t.test("links follow the viewer's permissions", async () => {
      assert.equal(visibleHref("OPERATOR", "/parties/1"), null);
      assert.equal(visibleHref("OPERATOR", "/grn/1"), null);
      assert.equal(visibleHref("OPERATOR", "/lots/3"), "/lots/3");
      assert.equal(visibleHref("OPERATOR", "/lots/trace?serialId=9"), "/lots/trace?serialId=9");
      assert.equal(visibleHref("OPERATOR", "/issue-slips/4"), "/issue-slips/4");
      assert.equal(visibleHref("ADMIN", "/parties/1"), "/parties/1");
      assert.equal(visibleHref("OPERATOR", null), null);

      const asOperator = await lots.traceLookup({ lot: "B-1", role: "OPERATOR" });
      const grnNode = asOperator.backward!.children.find((c) => c.kind === "GRN")!;
      assert.equal(grnNode.href, null);
      assert.equal(grnNode.children[0].label, "Godavari Metals");
      assert.equal(grnNode.children[0].href, null);
      assert.equal(asOperator.backward!.href, `/lots/${(await lotOf("B-1")).id}`);
      const asAdmin = await lots.traceLookup({ lot: "B-1", role: "ADMIN" });
      assert.equal(asAdmin.backward!.children.find((c) => c.kind === "GRN")!.href, `/grn/${ids.grn}`);
      await assertCacheMatches();
    });
  } finally {
    await db.cleanup();
  }
});
