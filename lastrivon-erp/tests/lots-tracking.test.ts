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
const edgesInto = async (childLotId: number) =>
  (await prisma.lotGenealogy.findMany({ where: { childLotId }, orderBy: { id: "asc" }, select: { parentLotId: true, qty: true } }))
    .map((e) => [e.parentLotId, Number(e.qty)]);

/**
 * Stock history of one rod: on hand before lot tracking began (opening 55, issue slip on 20 Sep),
 * a GRN on 10 Nov and a second issue slip on 15 Nov.
 */
async function setup(): Promise<void> {
  db = await setupPrismaTestDb();
  prisma = db.prisma;
  lots = await import("../src/server/api/lots");
  for (const code of ["WH-MAIN", "WH-RM", "WH-FG", "WH-BAY"]) ids[code] = (await prisma.warehouse.create({ data: { code, name: code } })).id;
  ids.supplier = (await prisma.party.create({ data: { code: "S-T2", name: "Konkan Alloys", type: "SUPPLIER" } })).id;
  const kg = await prisma.uom.create({ data: { code: "KG", name: "Kilogram" } });
  const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
  ids.rod = (await prisma.item.create({ data: { code: "RM-ROD", name: "EN8 rod", type: "RAW_MATERIAL", uomId: kg.id, lotTracked: true } })).id;
  ids.shaft = (await prisma.item.create({ data: { code: "FG-SHAFT", name: "Pump shaft", type: "FINISHED", uomId: nos.id, lotTracked: true } })).id;

  await ledger(ids.rod, ids["WH-RM"], "2026-09-01", "OPENING", null, "SE-26-00911", 55, 0);
  const early = await prisma.issueSlip.create({
    data: { number: "IS-26-00911", date: D("2026-09-20"), warehouseId: ids["WH-RM"], bay: "BAY-01", status: "ISSUED", lines: { create: [{ itemId: ids.rod, qty: 5 }] } },
  });
  ids.earlySlip = early.id;
  await ledger(ids.rod, ids["WH-RM"], "2026-09-20", "ISSUE_SLIP_OUT", early.id, early.number, 0, 5);

  const grn = await prisma.gRN.create({
    data: {
      number: "GRN-26-00911", date: D("2026-11-10"), partyId: ids.supplier, status: "ACCEPTED",
      lines: { create: [{ itemId: ids.rod, qty: 30, qtyAccepted: 30, rate: 88 }] },
    },
    include: { lines: true },
  });
  ids.grnLine = grn.lines[0].id;
  await ledger(ids.rod, ids["WH-RM"], "2026-11-10", "GRN", grn.id, grn.number, 30, 0);

  const later = await prisma.issueSlip.create({
    data: { number: "IS-26-00912", date: D("2026-11-15"), warehouseId: ids["WH-RM"], bay: "BAY-02", status: "ISSUED", lines: { create: [{ itemId: ids.rod, qty: 10 }] } },
  });
  ids.laterSlip = later.id;
  await ledger(ids.rod, ids["WH-RM"], "2026-11-15", "ISSUE_SLIP_OUT", later.id, later.number, 0, 10);
}

it("lot tracking start: dated opening lots, pending work, genealogy auto-linking and trace fallbacks", async (t) => {
  await setup();
  try {

    await t.test("caps an opening lot by the stock outside lots on the opening date, not today", async () => {
      // today the rod has 70 KG outside lots, but on 5 Oct only 50 KG were on hand
      rejected(await call(lots.openingLots({ itemId: ids.rod, warehouseId: ids["WH-RM"], date: "2026-10-05", lots: [{ qty: 60 }] }, admin)), 422,
        /Only 50 KG of RM-ROD in WH-RM was outside lots on .*stock 50 KG, in lots 0 KG/);
      rejected(await call(lots.openingLots({ itemId: ids.rod, warehouseId: ids["WH-RM"], date: "2099-01-01", lots: [{ qty: 1 }] }, admin)), 422, /future/);
      const opened = okBody(await call(lots.openingLots({ itemId: ids.rod, warehouseId: ids["WH-RM"], date: "2026-10-05", lots: [{ qty: 50, supplierLotNo: "ht-7710" }] }, admin)));
      assert.equal(opened.lots[0].lotNo, "LOT-261005-001");
      assert.equal(opened.lots[0].status, "RELEASED", "no incoming QC on this item");

      okBody(await call(lots.receiveLots({ grnLineId: ids.grnLine, lots: [{ qty: 30, supplierLotNo: "HT-7790" }] }, admin)));
      assert.equal((await lotOf("LOT-261110-001")).supplierLotNo, "HT-7790");
      // by 20 Nov everything on hand is in lots: nothing left to open
      rejected(await call(lots.openingLots({ itemId: ids.rod, warehouseId: ids["WH-RM"], date: "2026-11-20", lots: [{ qty: 1 }] }, admin)), 422, /Only 0 KG/);

      // the 15 Nov issue slip is not allocated yet, so the lots hold 10 KG more than the ledger
      const recon = await lots.lotReconciliation();
      const row = recon.rows.find((r) => r.itemCode === "RM-ROD" && r.warehouseCode === "WH-RM")!;
      assert.equal(row.ledgerQty, 70);
      assert.equal(row.lotQty, 80);
      assert.equal(row.state, "OVER");
      assert.equal(row.firstLedgerDay, "2026-09-01");
      await assertCacheMatches();
    });

    await t.test("leaves documents dated before tracking started out of the allocation work list", async () => {
      const pending = await lots.pendingLotWork(admin);
      assert.deepEqual(pending.allocations.map((a) => [a.refNo, a.remaining]), [["IS-26-00912", 10]]);

      const early = await lots.allocationView("ISSUE_SLIP", ids.earlySlip, admin);
      assert.equal(early.lines[0].trackedSince, D("2026-10-05").toISOString());
      assert.ok(early.lines[0].date < early.lines[0].trackedSince!, "the 20 Sep slip predates the first lot");
      assert.deepEqual(early.lines[0].candidates.map((c) => c.suggested), [0, 0], "no lot existed on 20 Sep");

      const view = await lots.allocationView("ISSUE_SLIP", ids.laterSlip, admin);
      const line = view.lines[0];
      assert.deepEqual(line.candidates.map((c) => [c.lotNo, c.suggested]), [["LOT-261005-001", 10], ["LOT-261110-001", 0]], "FEFO without expiry: oldest receipt first");
      okBody(await call(lots.allocateLots({
        refType: "ISSUE_SLIP", refId: ids.laterSlip,
        lines: line.candidates.filter((c) => c.suggested > 0).map((c) => ({ itemId: ids.rod, lotId: c.lotId, qty: c.suggested })),
      }, admin)));
      assert.equal((await lots.pendingLotWork(admin)).allocations.length, 0);
      const recon = await lots.lotReconciliation();
      assert.equal(recon.rows.find((r) => r.itemCode === "RM-ROD" && r.warehouseCode === "WH-RM")!.state, "MATCHED");
      await assertCacheMatches();
    });

    await t.test("links consumption to the output lot whether it is recorded before or after the output", async () => {
      const batch = await prisma.productionBatch.create({
        data: {
          number: "PB-26-00911", date: D("2026-11-28"), itemId: ids.shaft, status: "COMPLETED", qtyPlanned: 10, qtyProduced: 10,
          completedAt: D("2026-12-01"), finishedWarehouseId: ids["WH-FG"],
          materials: { create: [{ itemId: ids.rod, qtyPlanned: 12, qtyConsumed: 12, warehouseId: ids["WH-RM"] }] },
        },
      });
      ids.batch = batch.id;
      await ledger(ids.rod, ids["WH-RM"], "2026-12-01", "PRODUCTION_CONSUME", batch.id, batch.number, 0, 12);
      await ledger(ids.shaft, ids["WH-FG"], "2026-12-01", "PRODUCTION_IN", batch.id, batch.number, 10, 0);
      const opening = await lotOf("LOT-261005-001");
      const grnLot = await lotOf("LOT-261110-001");

      // 1) consumption first: nothing to link to yet
      const first = okBody(await call(lots.produceLots({ batchId: batch.id, consumed: [{ lotId: opening.id, qty: 7 }] }, admin)));
      assert.equal(first.outputLot, null);
      assert.equal(await prisma.lotGenealogy.count(), 0);

      // 2) the first output lot picks up the earlier consumption
      okBody(await call(lots.produceLots({ batchId: batch.id, output: { qty: 6, lotNo: "SH-A" } }, admin)));
      const shA = await lotOf("SH-A");
      assert.deepEqual(await edgesInto(shA.id), [[opening.id, 7]]);

      // 3) consumption alone goes into the batch's only output lot
      const third = okBody(await call(lots.produceLots({ batchId: batch.id, consumed: [{ lotId: grnLot.id, qty: 3 }] }, admin)));
      assert.equal(third.outputLot.lotNo, "SH-A");
      assert.deepEqual(await edgesInto(shA.id), [[opening.id, 7], [grnLot.id, 3]]);
      const move = await prisma.lotMovement.findFirstOrThrow({ where: { lotId: grnLot.id, refType: "PRODUCTION_CONSUME" } });
      assert.equal(move.remarks, "Made into lot SH-A");

      // 4) a second output lot: already-linked consumption is not linked again
      okBody(await call(lots.produceLots({ batchId: batch.id, output: { qty: 4, lotNo: "SH-B" } }, admin)));
      const shB = await lotOf("SH-B");
      assert.deepEqual(await edgesInto(shB.id), []);

      // 5) with two output lots the user must say which one the material went into
      rejected(await call(lots.produceLots({ batchId: batch.id, consumed: [{ lotId: grnLot.id, qty: 2 }] }, admin)), 422, /PB-26-00911 has 2 output lots \(SH-A, SH-B\)/);
      okBody(await call(lots.produceLots({ batchId: batch.id, output: { lotId: shB.id }, consumed: [{ lotId: grnLot.id, qty: 2 }] }, admin)));
      assert.deepEqual(await edgesInto(shB.id), [[grnLot.id, 2]]);
      rejected(await call(lots.produceLots({ batchId: batch.id, output: { lotId: shB.id }, consumed: [{ lotId: grnLot.id, qty: 1 }] }, admin)), 422, /12 KG already recorded/);
      rejected(await call(lots.produceLots({ batchId: batch.id, output: { lotId: grnLot.id }, consumed: [] }, admin)), 422, /does not belong to this batch/);

      // backward from SH-B reaches the GRN lot only; forward from the opening lot reaches SH-A only
      const back = await lots.traceLookup({ lot: "sh-b" });
      const prod = back.backward!.children.find((c) => c.kind === "PRODUCTION")!;
      assert.equal(prod.label, "PB-26-00911");
      assert.deepEqual(prod.children.map((c) => c.label), ["LOT-261110-001"]);
      assert.equal(prod.note ?? null, null);
      const fwd = await lots.traceLookup({ lot: "LOT-261005-001" });
      const used = fwd.forward!.children.find((c) => c.kind === "PRODUCTION" && c.label === "PB-26-00911")!;
      assert.deepEqual(used.children.map((c) => c.label), ["SH-A"]);
      const issued = fwd.forward!.children.find((c) => c.kind === "ISSUE_SLIP");
      assert.equal(issued?.label, "IS-26-00912");
      await assertCacheMatches();
    });

    await t.test("traces an output lot without lot-to-lot links through everything its batch consumed", async () => {
      const batch = await prisma.productionBatch.create({
        data: {
          number: "PB-26-00912", date: D("2026-12-04"), itemId: ids.shaft, status: "COMPLETED", qtyPlanned: 4, qtyProduced: 4,
          completedAt: D("2026-12-05"), finishedWarehouseId: ids["WH-FG"],
          materials: { create: [{ itemId: ids.rod, qtyPlanned: 4, qtyConsumed: 4, warehouseId: ids["WH-RM"] }] },
        },
      });
      await ledger(ids.rod, ids["WH-RM"], "2026-12-05", "PRODUCTION_CONSUME", batch.id, batch.number, 0, 4);
      await ledger(ids.shaft, ids["WH-FG"], "2026-12-05", "PRODUCTION_IN", batch.id, batch.number, 4, 0);
      okBody(await call(lots.produceLots({ batchId: batch.id, output: { qty: 2, lotNo: "SH-C" } }, admin)));
      okBody(await call(lots.produceLots({ batchId: batch.id, output: { qty: 2, lotNo: "SH-D" } }, admin)));
      const shC = await lotOf("SH-C");
      const grnLot = await lotOf("LOT-261110-001");
      okBody(await call(lots.produceLots({ batchId: batch.id, output: { lotId: shC.id }, consumed: [{ lotId: grnLot.id, qty: 4 }] }, admin)));

      const linked = await lots.traceLookup({ lot: "SH-C" });
      const viaEdge = linked.backward!.children.find((c) => c.kind === "PRODUCTION")!;
      assert.deepEqual(viaEdge.children.map((c) => c.label), ["LOT-261110-001"]);
      assert.equal(viaEdge.note ?? null, null);

      const unlinked = await lots.traceLookup({ lot: "SH-D" });
      const viaBatch = unlinked.backward!.children.find((c) => c.kind === "PRODUCTION")!;
      assert.match(String(viaBatch.note), /not linked to one output lot/);
      assert.deepEqual(viaBatch.children.map((c) => [c.label, c.qty]), [["LOT-261110-001", 4]]);

      // the production panel view agrees: everything consumed is recorded, nothing left to lot
      const panel = await lots.productionLotView(batch.id, admin);
      assert.ok(panel);
      assert.equal(panel.output?.remaining, 0);
      assert.deepEqual(panel.materials.map((m) => [m.itemCode, m.consumed, m.recorded, m.remaining]), [["RM-ROD", 4, 4, 0]]);
      assert.equal(Number((await lotOf("LOT-261110-001")).qtyAvailable), 21);
      await assertCacheMatches();
    });
  } finally {
    await db.cleanup();
  }
});
