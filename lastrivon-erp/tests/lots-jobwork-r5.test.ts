import assert from "node:assert/strict";
import { after, it } from "node:test";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Round 5 · lots follow job work, and trace links follow row scope.
 *
 * Bug A — a vendor work order issue moved the stock ledger but no lot, so the lots ran ahead of the
 * ledger (reconciliation OVER) and the seed patched it with an ADJUSTMENT:
 *  - the issue draws released lots FEFO (JOBWORK_OUT on the jobwork challan); what the lots do not
 *    cover may come only from stock outside lots, else 422 naming both quantities;
 *  - serial lots move only the serial numbers named on the line (else 422), and they sit with the
 *    vendor (ISSUED, party = vendor, no warehouse) while out;
 *  - the vendor-return GRN puts the accepted quantity back into the lots it left from (JOBWORK_RETURN,
 *    latest draw first, net of earlier returns, never more than was drawn; a rework order's return
 *    refills the original issue's lots); the rest stays outside lots and is listed for lots on the
 *    GRN; rejected pieces move no lot;
 *  - the stand-alone jobwork challan does the same (JOBWORK_OUT on create, JOBWORK_IN on receive).
 *  At every step the lots never exceed the ledger (no OVER row) and each lot cache matches its rows.
 *
 * Bug B — /lots/trace (and the lot page) linked records the viewer cannot open: a node keeps its link
 * only when that viewer can open that very record (openableHrefs: module + the detail page's row
 * scope); the node itself stays, as plain text.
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

// One migrated DB for the file: the app's @/lib/db client binds to the first DB a test file opens.
let sharedDb: TestDb | undefined;
after(async () => { await sharedDb?.cleanup(); });

it("job work moves lots out and back; trace and lot-page links follow the viewer's row scope", async (t) => {
  sharedDb = await setupPrismaTestDb();
  const prisma: PrismaClient = sharedDb.prisma;
  const lots = await import("../src/server/api/lots");
  const vf = await import("../src/server/api/vendorFlow");
  const { runAction } = await import("../src/server/api/actions");
  const { createDoc } = await import("../src/server/api/documents");
  const { postMovement } = await import("../src/lib/stock");
  const { openableHrefs } = await import("../src/lib/openableLinks");
  const { movementLabel, refHref, visibleHref } = await import("../src/lib/lots");

  // ── fictional demo master data ──
  const wh = async (code: string) => (await prisma.warehouse.create({ data: { code, name: code } })).id;
  const RM = await wh("WH-RM");
  const FG = await wh("WH-FG");
  const MAIN = await wh("WH-MAIN");
  const vendorParty = await prisma.party.create({ data: { code: "SUP-R5", name: "Kaveri Turning Works", type: "SUPPLIER" } });
  const machining = await prisma.department.create({ data: { code: "MCH5", name: "Machining" } });
  const assembly = await prisma.department.create({ data: { code: "ASM5", name: "Assembly" } });
  const mkUser = async (email: string, role: SessionUser["role"], extra: { departmentId?: number; partyId?: number } = {}): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role, ...extra } });
    return { id: u.id, email: u.email, name: u.name, role, departmentId: u.departmentId, partyId: u.partyId };
  };
  const admin = await mkUser("admin@r5.test", "ADMIN");
  const dh = await mkUser("dh-machining@r5.test", "DEPARTMENT_HEAD", { departmentId: machining.id });
  const dhOther = await mkUser("dh-assembly@r5.test", "DEPARTMENT_HEAD", { departmentId: assembly.id });
  const operator = await mkUser("operator@r5.test", "OPERATOR");
  const vendor = await mkUser("dispatch@kaveri.r5.test", "VENDOR", { partyId: vendorParty.id });
  const kg = await prisma.uom.create({ data: { code: "KG", name: "Kilogram" } });
  const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
  const bar = await prisma.item.create({ data: { code: "RB-R5-SS304", name: "SS304 bright bar 20 mm", type: "RAW_MATERIAL", uomId: kg.id, lotTracked: true, shelfLifeDays: 365 } });
  const valve = await prisma.item.create({ data: { code: "FG-R5-VALVE", name: "Ball valve body", type: "FINISHED", uomId: nos.id, lotTracked: true, serialTracked: true } });
  const en8 = await prisma.item.create({ data: { code: "RB-R5-EN8", name: "EN8 bar 25 mm", type: "RAW_MATERIAL", uomId: kg.id, lotTracked: true } });
  const tracer = await prisma.item.create({ data: { code: "RB-R5-TRC", name: "EN24 bar 40 mm", type: "RAW_MATERIAL", uomId: kg.id, lotTracked: true } });

  const D = (s: string) => new Date(`${s}T00:00:00.000Z`);
  const opening = async (itemId: number, warehouseId: number, qty: number) =>
    postMovement({ itemId, warehouseId, date: D("2026-12-01"), refType: "OPENING", refNo: "OPEN-R5", qtyIn: qty }, prisma);
  await opening(bar.id, RM, 55);
  await opening(valve.id, FG, 3);
  await opening(en8.id, MAIN, 10);
  await opening(tracer.id, RM, 20);
  ok(await call(lots.openingLots({ itemId: bar.id, warehouseId: RM, date: "2026-12-01", lots: [
    { lotNo: "R5-A", qty: 20, expiryDate: "2027-09-30" },
    { lotNo: "R5-B", qty: 15, expiryDate: "2027-03-31" },
  ] }, admin)));
  ok(await call(lots.openingLots({ itemId: bar.id, warehouseId: RM, date: "2026-12-01", quarantine: true, lots: [{ lotNo: "R5-Q", qty: 5, expiryDate: "2027-06-30" }] }, admin)));
  ok(await call(lots.openingLots({ itemId: valve.id, warehouseId: FG, date: "2026-12-01", lots: [{ lotNo: "R5-V1", qty: 3, serialNos: ["R5V-001", "R5V-002", "R5V-003"] }] }, admin)));
  ok(await call(lots.openingLots({ itemId: en8.id, warehouseId: MAIN, date: "2026-12-01", lots: [{ lotNo: "R5-E1", qty: 10 }] }, admin)));
  ok(await call(lots.openingLots({ itemId: tracer.id, warehouseId: RM, date: "2026-12-01", lots: [{ lotNo: "R5-T1", qty: 20 }] }, admin)));

  const lot = (lotNo: string) => prisma.inventoryLot.findFirstOrThrow({ where: { lotNo } });
  const avail = async (lotNo: string) => Number((await lot(lotNo)).qtyAvailable);
  /** Σ qtyOut − Σ qtyIn of one document's lot rows, per lot number. */
  const moved = async (refType: string, refId: number) => {
    const rows = await prisma.lotMovement.findMany({ where: { refType, refId }, select: { qtyIn: true, qtyOut: true, lot: { select: { lotNo: true } } } });
    const out: Record<string, number> = {};
    for (const r of rows) out[r.lot!.lotNo] = Math.round(((out[r.lot!.lotNo] ?? 0) + Number(r.qtyOut) - Number(r.qtyIn)) * 1000) / 1000;
    return out;
  };
  /** No lot runs ahead of the ledger, and every lot cache equals Σ in − Σ out of its rows. */
  const assertNoDrift = async () => {
    const { rows } = await lots.lotReconciliation();
    assert.deepEqual(rows.filter((r) => r.state === "OVER").map((r) => `${r.itemCode}@${r.warehouseCode}`), [], "lots never exceed the stock ledger");
    for (const l of await prisma.inventoryLot.findMany({ select: { id: true, lotNo: true, qtyAvailable: true } })) {
      const agg = await prisma.lotMovement.aggregate({ where: { lotId: l.id }, _sum: { qtyIn: true, qtyOut: true } });
      assert.equal(Number(l.qtyAvailable), Math.round((Number(agg._sum.qtyIn ?? 0) - Number(agg._sum.qtyOut ?? 0)) * 1000) / 1000, `cache of ${l.lotNo}`);
    }
  };
  const recon = async (itemId: number, warehouseId: number) => {
    const row = (await lots.lotReconciliation()).rows.find((r) => r.itemId === itemId && r.warehouseId === warehouseId);
    assert.ok(row, "reconciliation row");
    return { ledger: row.ledgerQty, lots: row.lotQty, untracked: row.untracked, state: row.state };
  };

  // ── a vendor work order for 60 KG of bar (Machining) ──
  const created = ok(await call(vf.createVendorWorkOrder({
    partyId: vendorParty.id, departmentId: machining.id, date: "2026-12-09", instructions: "Turn to drawing T-55",
    lines: [{ itemId: bar.id, description: "Turned spindle blank", uom: "KG", qtyOrdered: 60, rate: 0, gstRate: 0 }],
  }, admin)));
  const vwoId = Number(created.id);
  const vwoLine = await prisma.vendorWorkOrderLine.findFirstOrThrow({ where: { workOrderId: vwoId } });
  const issue = (qty: number, extra: Record<string, unknown> = {}) =>
    call(vf.issueVendorWorkOrder(vwoId, { warehouseId: RM, date: "2026-12-10", lines: [{ workOrderLineId: vwoLine.id, qty, ...extra }] }, admin));

  let jw1 = 0;
  let jw2 = 0;
  await t.test("VWO issue draws released lots FEFO (earliest expiry first) on the jobwork challan", async () => {
    jw1 = Number(ok(await issue(25)).jobworkId);
    assert.deepEqual(await moved("JOBWORK_OUT", jw1), { "R5-B": 15, "R5-A": 10 }, "R5-B expires first and is used up, R5-A gives the rest; quarantine R5-Q is never picked");
    const b = await lot("R5-B");
    assert.equal(Number(b.qtyAvailable), 0);
    assert.equal(b.status, "CONSUMED");
    assert.equal(await avail("R5-A"), 10);
    assert.equal(await avail("R5-Q"), 5);
    const row = await prisma.lotMovement.findFirstOrThrow({ where: { refType: "JOBWORK_OUT", refId: jw1 } });
    const challan = await prisma.jobworkChallan.findUniqueOrThrow({ where: { id: jw1 } });
    assert.equal(row.refNo, challan.number);
    assert.equal(movementLabel("JOBWORK_OUT"), "Sent for job work");
    assert.equal(refHref("JOBWORK_OUT", jw1), `/jobwork/${jw1}`);
    assert.deepEqual(await recon(bar.id, RM), { ledger: 30, lots: 15, untracked: 15, state: "UNTRACKED" });
    await assertNoDrift();
  });

  await t.test("mixed issue: the lots first, the rest from stock outside lots", async () => {
    jw2 = Number(ok(await issue(20)).jobworkId);
    assert.deepEqual(await moved("JOBWORK_OUT", jw2), { "R5-A": 10 }, "10 KG from the last released lot, 10 KG from untracked stock");
    assert.equal(await avail("R5-A"), 0);
    assert.deepEqual(await recon(bar.id, RM), { ledger: 10, lots: 5, untracked: 5, state: "UNTRACKED" });
    await assertNoDrift();
  });

  await t.test("short stock: 422 names the released-lot and the untracked quantity, nothing is written", async () => {
    const challans = await prisma.jobworkChallan.count();
    const ledgerRows = await prisma.stockLedger.count();
    rejected(await issue(10), 422, /Cannot send 10 KG of RB-R5-SS304 from WH-RM for job work on .*: released lots cover 0 KG and stock outside lots is 5 KG \(5 KG short\); 5 KG more is in lots that cannot be issued/);
    assert.equal(await prisma.jobworkChallan.count(), challans, "no challan");
    assert.equal(await prisma.stockLedger.count(), ledgerRows, "no ledger row");
    assert.equal(Number((await prisma.vendorWorkOrderLine.findUniqueOrThrow({ where: { id: vwoLine.id } })).qtySent), 45, "the line claim rolled back");
    await assertNoDrift();
  });

  let grn1 = 0;
  await t.test("vendor-return GRN: the accepted quantity goes back into the drawn lots, latest draw first", async () => {
    const delivery = ok(await call(vf.createVendorDelivery({ workOrderId: vwoId, date: "2026-12-15", lines: [{ workOrderLineId: vwoLine.id, qty: 30 }] }, vendor)));
    grn1 = Number(delivery.grnId);
    const line = await prisma.grnLine.findFirstOrThrow({ where: { grnId: grn1 } });
    ok(await call(runAction("grn", grn1, "accept", undefined, {
      accepted: { [String(line.id)]: 28 }, rejectionReasons: { [String(line.id)]: "Turned undersize" },
    }, admin)));
    // draws, oldest first: R5-B 15, R5-A 10 (JW 1), R5-A 10 (JW 2) → 28 back: R5-A 10 + 10, then R5-B 8
    assert.deepEqual(await moved("JOBWORK_RETURN", grn1), { "R5-A": -20, "R5-B": -8 });
    const b = await lot("R5-B");
    assert.equal(Number(b.qtyAvailable), 8);
    assert.equal(b.status, "RELEASED", "a used-up lot that gets material back is released again");
    assert.equal(await avail("R5-A"), 20);
    assert.equal(refHref("JOBWORK_RETURN", grn1), `/grn/${grn1}`);
    // ledger 10 + 28 accepted; the 2 rejected pieces never enter stock and move no lot
    assert.deepEqual(await recon(bar.id, RM), { ledger: 38, lots: 33, untracked: 5, state: "UNTRACKED" });

    const view = await lots.grnLotView(grn1);
    const l = view!.lines[0];
    assert.equal(l.accepted, 28);
    assert.equal(l.lotted, 28, "everything accepted is already in lots");
    assert.equal(l.remaining, 0);
    assert.deepEqual(l.lots.map((x) => [x.lotNo, x.qty, x.jobworkReturn]).sort(), [["R5-A", 20, true], ["R5-B", 8, true]]);
    const pending = await lots.pendingLotWork(admin);
    assert.ok(!pending.receipts.some((r) => r.grnId === grn1), "nothing to record on the return GRN");
    await assertNoDrift();
  });

  let reworkGrn = 0;
  let reworkVwoId = 0;
  await t.test("a rework order's return refills the original issue's lots", async () => {
    const line = await prisma.grnLine.findFirstOrThrow({ where: { grnId: grn1 } });
    const rejection = await prisma.vendorRejection.findFirstOrThrow({ where: { grnLineId: line.id } });
    const rework = ok(await call(vf.disposeVendorRejection(rejection.id, { type: "REWORK", qty: 2, reason: "Re-turn the undersize pieces", date: "2026-12-16" }, admin)));
    reworkVwoId = Number(rework.reworkWorkOrderId);
    const reworkLine = await prisma.vendorWorkOrderLine.findFirstOrThrow({ where: { workOrderId: reworkVwoId } });
    assert.equal(await prisma.lotMovement.count({ where: { refType: "JOBWORK_OUT", refId: { notIn: [jw1, jw2] } } }), 0, "the rework order sends nothing out of stock");
    const delivery = ok(await call(vf.createVendorDelivery({ workOrderId: reworkVwoId, date: "2026-12-18", lines: [{ workOrderLineId: reworkLine.id, qty: 2 }] }, vendor)));
    reworkGrn = Number(delivery.grnId);
    const rl = await prisma.grnLine.findFirstOrThrow({ where: { grnId: reworkGrn } });
    ok(await call(runAction("grn", reworkGrn, "accept", undefined, { accepted: { [String(rl.id)]: 2 } }, admin)));
    assert.deepEqual(await moved("JOBWORK_RETURN", reworkGrn), { "R5-B": -2 }, "R5-B still had 7 KG out with the vendor");
    assert.equal(await avail("R5-B"), 10);
    assert.deepEqual(await recon(bar.id, RM), { ledger: 40, lots: 35, untracked: 5, state: "UNTRACKED" });
    await assertNoDrift();
  });

  await t.test("the last return fills the lots up to what was drawn; the rest stays untracked and is listed for lots", async () => {
    const delivery = ok(await call(vf.createVendorDelivery({ workOrderId: vwoId, date: "2026-12-20", lines: [{ workOrderLineId: vwoLine.id, qty: 15 }] }, vendor)));
    const grn3 = Number(delivery.grnId);
    const line = await prisma.grnLine.findFirstOrThrow({ where: { grnId: grn3 } });
    ok(await call(runAction("grn", grn3, "accept", undefined, { accepted: { [String(line.id)]: 15 } }, admin)));
    assert.deepEqual(await moved("JOBWORK_RETURN", grn3), { "R5-B": -5 }, "only 5 KG of the drawn lots was still out");
    assert.equal(await avail("R5-A"), 20);
    assert.equal(await avail("R5-B"), 15);
    assert.deepEqual(await recon(bar.id, RM), { ledger: 55, lots: 40, untracked: 15, state: "UNTRACKED" }, "back where it started");

    const view = (await lots.grnLotView(grn3))!.lines[0];
    assert.equal(view.lotted, 5);
    assert.equal(view.remaining, 10);
    const pending = (await lots.pendingLotWork(admin)).receipts.find((r) => r.grnLineId === line.id);
    assert.equal(pending?.remaining, 10, "the untracked rest is waiting for lots on the GRN");
    rejected(await call(lots.receiveLots({ grnLineId: line.id, lots: [{ lotNo: "R5-C", qty: 11, expiryDate: "2027-12-31" }] }, admin)), 422, /only 15 KG were accepted \(5 KG already in lots, 5 KG of it back from job work\)/);
    ok(await call(lots.receiveLots({ grnLineId: line.id, lots: [{ lotNo: "R5-C", qty: 10, expiryDate: "2027-12-31" }] }, admin)));
    assert.equal((await lots.grnLotView(grn3))!.lines[0].remaining, 0);
    assert.deepEqual(await recon(bar.id, RM), { ledger: 55, lots: 50, untracked: 5, state: "UNTRACKED" });
    await assertNoDrift();
  });

  await t.test("serial items: unnamed serials are refused; named serials go to the vendor and come back", async () => {
    const vwo2 = ok(await call(vf.createVendorWorkOrder({
      partyId: vendorParty.id, departmentId: machining.id, date: "2026-12-09",
      lines: [{ itemId: valve.id, description: "Bore and lap seat", uom: "NOS", qtyOrdered: 3, rate: 0, gstRate: 0 }],
    }, admin)));
    const id2 = Number(vwo2.id);
    const line2 = await prisma.vendorWorkOrderLine.findFirstOrThrow({ where: { workOrderId: id2 } });
    const send = (qty: number, serialIds?: number[]) =>
      call(vf.issueVendorWorkOrder(id2, { warehouseId: FG, date: "2026-12-11", lines: [{ workOrderLineId: line2.id, qty, ...(serialIds ? { serialIds } : {}) }] }, admin));
    rejected(await send(2), 422, /FG-R5-VALVE is serial-tracked: 2 NOS would leave from serial lot R5-V1 in WH-FG\. Name the serial numbers/);
    const serial = (no: string) => prisma.serialNumber.findFirstOrThrow({ where: { serialNo: no } });
    const s1 = await serial("R5V-001");
    const s2 = await serial("R5V-002");
    const jw = Number(ok(await send(2, [s1.id, s2.id])).jobworkId);
    assert.deepEqual(await moved("JOBWORK_OUT", jw), { "R5-V1": 2 });
    for (const no of ["R5V-001", "R5V-002"]) {
      const s = await serial(no);
      assert.equal(s.status, "ISSUED");
      assert.equal(s.warehouseId, null, "out of the store");
      assert.equal(s.partyId, vendorParty.id, "with the vendor");
    }
    rejected(await send(1, [s1.id]), 409, /R5V-001 of FG-R5-VALVE is not in stock in WH-FG/);
    assert.equal(await avail("R5-V1"), 1);

    const delivery = ok(await call(vf.createVendorDelivery({ workOrderId: id2, date: "2026-12-19", lines: [{ workOrderLineId: line2.id, qty: 2 }] }, vendor)));
    const grn = Number(delivery.grnId);
    const gl = await prisma.grnLine.findFirstOrThrow({ where: { grnId: grn } });
    ok(await call(runAction("grn", grn, "accept", undefined, { accepted: { [String(gl.id)]: 1 }, rejectionReasons: { [String(gl.id)]: "Seat scored" } }, admin)));
    const back = await prisma.lotMovement.findMany({ where: { refType: "JOBWORK_RETURN", refId: grn }, select: { serialId: true, qtyIn: true } });
    assert.equal(back.length, 1);
    assert.equal(back[0].serialId, s2.id, "the latest serial drawn comes back first");
    assert.equal((await serial("R5V-002")).status, "IN_STOCK");
    assert.equal((await serial("R5V-002")).warehouseId, FG);
    assert.equal((await serial("R5V-001")).status, "ISSUED", "the rejected piece stays out");
    assert.equal(await avail("R5-V1"), 2);
    assert.deepEqual(await recon(valve.id, FG), { ledger: 2, lots: 2, untracked: 0, state: "MATCHED" });
    await assertNoDrift();
  });

  let legacyJw = 0;
  await t.test("stand-alone jobwork challan: lots out on create, good pieces back into them on receive", async () => {
    const res = ok(await call(createDoc("jobwork", { partyId: vendorParty.id, warehouseId: MAIN, date: "2026-12-12", lines: [{ itemId: en8.id, qtySent: 6 }] }, admin)));
    legacyJw = Number(res.id);
    assert.deepEqual(await moved("JOBWORK_OUT", legacyJw), { "R5-E1": 6 });
    rejected(await call(createDoc("jobwork", { partyId: vendorParty.id, warehouseId: MAIN, date: "2026-12-12", lines: [{ itemId: en8.id, qtySent: 5 }] }, admin)), 422, /released lots cover 4 KG and stock outside lots is 0 KG \(1 KG short\)/);
    const line = await prisma.jobworkLine.findFirstOrThrow({ where: { challanId: legacyJw } });
    ok(await call(runAction("jobwork", legacyJw, "receive", undefined, { received: { [line.id]: 4 }, used: { [line.id]: 1 }, rejected: { [line.id]: 1 } }, admin)));
    assert.deepEqual(await moved("JOBWORK_IN", legacyJw), { "R5-E1": -4 }, "used and rejected pieces move no lot");
    assert.equal(await avail("R5-E1"), 8);
    assert.deepEqual(await recon(en8.id, MAIN), { ledger: 8, lots: 8, untracked: 0, state: "MATCHED" });
    await assertNoDrift();
  });

  // ── Bug B: a lot consumed by in-scope and out-of-scope production / issue slips ──
  const jcIn = await prisma.jobcard.create({ data: { number: "JC-R5-IN", date: D("2026-12-05"), itemDescription: "Spindle", qtyOrdered: 2, status: "IN_PROGRESS", assignedOperatorId: operator.id } });
  const jcOut = await prisma.jobcard.create({ data: { number: "JC-R5-OUT", date: D("2026-12-05"), itemDescription: "Gear shaft", qtyOrdered: 2, status: "IN_PROGRESS" } });
  const drawing = await prisma.attachment.create({ data: { refType: "JOBCARD", refId: jcIn.id, filename: "spindle-r5.pdf", storedName: "r5-test.pdf", mimeType: "application/pdf", size: 100 } });
  await prisma.assignment.create({ data: { attachmentId: drawing.id, assignedById: admin.id, assignedToId: dh.id, departmentId: machining.id } });
  const pbIn = await prisma.productionBatch.create({ data: { number: "PB-R5-IN", date: D("2026-12-06"), itemId: tracer.id, qtyPlanned: 2, jobcardId: jcIn.id } });
  const pbOut = await prisma.productionBatch.create({ data: { number: "PB-R5-OUT", date: D("2026-12-06"), itemId: tracer.id, qtyPlanned: 2, jobcardId: jcOut.id } });
  const slipIn = await prisma.issueSlip.create({ data: { number: "IS-R5-IN", date: D("2026-12-06"), warehouseId: RM, bay: "BAY-01", jobcardId: jcIn.id } });
  const slipOut = await prisma.issueSlip.create({ data: { number: "IS-R5-OUT", date: D("2026-12-06"), warehouseId: RM, bay: "BAY-02", jobcardId: jcOut.id } });
  const t1 = await lot("R5-T1");
  for (const [refType, refId, refNo] of [
    ["PRODUCTION_CONSUME", pbIn.id, pbIn.number], ["PRODUCTION_CONSUME", pbOut.id, pbOut.number],
    ["ISSUE_SLIP", slipIn.id, slipIn.number], ["ISSUE_SLIP", slipOut.id, slipOut.number],
  ] as const) {
    await prisma.lotMovement.create({ data: { itemId: tracer.id, lotId: t1.id, warehouseId: RM, date: D("2026-12-06"), refType, refId, refNo, qtyOut: 2 } });
  }
  await lots.syncLotCache(prisma, t1.id);

  type Node = { kind: string; label: string; href?: string | null; children: Node[] };
  const flat = (n: Node | null, out: Node[] = []): Node[] => { if (n) { out.push(n); for (const c of n.children) flat(c, out); } return out; };
  const traceLinks = async (lotId: number, user: SessionUser) => {
    const r = await lots.traceLookup({ lotId, role: user.role, user });
    const nodes = [...flat(r.backward as Node | null), ...flat(r.forward as Node | null)];
    return new Map(nodes.map((n) => [`${n.kind}:${n.label}`, n.href ?? null]));
  };
  /** The links /lots/[id] renders for the lot's movements (the page's own rule). */
  const pageLinks = async (lotId: number, user: SessionUser) => {
    const d = await lots.lotDetail(lotId);
    const hrefs = d!.movements.map((m) => visibleHref(user.role, refHref(m.refType, m.refId)));
    const open = await openableHrefs(user, hrefs);
    return new Set(hrefs.filter((h): h is string => Boolean(h && open.has(h))));
  };

  await t.test("trace: production, issue-slip and jobcard nodes link only for viewers who can open them", async () => {
    const asAdmin = await traceLinks(t1.id, admin);
    assert.equal(asAdmin.get("PRODUCTION:PB-R5-IN"), `/production/${pbIn.id}`);
    assert.equal(asAdmin.get("PRODUCTION:PB-R5-OUT"), `/production/${pbOut.id}`);
    assert.equal(asAdmin.get("ISSUE_SLIP:IS-R5-IN"), `/issue-slips/${slipIn.id}`);
    assert.equal(asAdmin.get("ISSUE_SLIP:IS-R5-OUT"), `/issue-slips/${slipOut.id}`);
    assert.equal(asAdmin.get("JOBCARD:JC-R5-OUT"), `/jobcards/${jcOut.id}`);

    for (const viewer of [dh, operator]) {
      const links = await traceLinks(t1.id, viewer);
      const who = viewer.role;
      // in scope: the Machining drawing assignment (head) / the assigned operator
      assert.equal(links.get("PRODUCTION:PB-R5-IN"), `/production/${pbIn.id}`, `${who}: own batch`);
      assert.equal(links.get("ISSUE_SLIP:IS-R5-IN"), `/issue-slips/${slipIn.id}`, `${who}: own slip`);
      assert.equal(links.get("JOBCARD:JC-R5-IN"), `/jobcards/${jcIn.id}`, `${who}: own jobcard`);
      // out of scope: the node stays, without a link
      assert.ok(links.has("PRODUCTION:PB-R5-OUT") && links.has("ISSUE_SLIP:IS-R5-OUT") && links.has("JOBCARD:JC-R5-OUT"), `${who}: every node is still shown`);
      assert.equal(links.get("PRODUCTION:PB-R5-OUT"), null, `${who}: another project's batch`);
      assert.equal(links.get("ISSUE_SLIP:IS-R5-OUT"), null, `${who}: another project's slip`);
      assert.equal(links.get("JOBCARD:JC-R5-OUT"), null, `${who}: another project's jobcard`);
      assert.equal(links.get("LOT:R5-T1"), `/lots/${t1.id}`, `${who}: the lot itself`);
    }
    const other = await traceLinks(t1.id, dhOther);
    assert.equal(other.get("PRODUCTION:PB-R5-IN"), null, "a head of another department");
    assert.equal(other.get("JOBCARD:JC-R5-IN"), null);
  });

  await t.test("trace: job-work nodes (challan, return GRN, vendor, work order) follow the same rule", async () => {
    const b = await lot("R5-B");
    const vwo = await prisma.vendorWorkOrder.findUniqueOrThrow({ where: { id: vwoId } });
    const challan = await prisma.jobworkChallan.findUniqueOrThrow({ where: { id: jw1 } });
    const g1 = await prisma.gRN.findUniqueOrThrow({ where: { id: grn1 } });
    const asAdmin = await traceLinks(b.id, admin);
    assert.equal(asAdmin.get(`JOBWORK:${challan.number}`), `/jobwork/${jw1}`);
    assert.equal(asAdmin.get(`GRN:${g1.number}`), `/grn/${grn1}`);
    assert.equal(asAdmin.get(`VWO:${vwo.number}`), `/vendor-work-orders/${vwoId}`);
    assert.equal(asAdmin.get(`SUPPLIER:${vendorParty.name}`), `/parties/${vendorParty.id}`);

    const asHead = await traceLinks(b.id, dh);
    assert.equal(asHead.get(`JOBWORK:${challan.number}`), null, "the jobwork module is not the head's");
    assert.equal(asHead.get(`GRN:${g1.number}`), null, "nor GRNs");
    assert.equal(asHead.get(`VWO:${vwo.number}`), `/vendor-work-orders/${vwoId}`, "a Machining work order");
    const asOther = await traceLinks(b.id, dhOther);
    assert.ok(asOther.has(`VWO:${vwo.number}`));
    assert.equal(asOther.get(`VWO:${vwo.number}`), null, "another department's work order");
    const asOperator = await traceLinks(b.id, operator);
    assert.equal(asOperator.get(`VWO:${vwo.number}`), null);
    assert.equal(asOperator.get(`SUPPLIER:${vendorParty.name}`), null);
    assert.equal(asOperator.get(`JOBWORK:${challan.number}`), null);
  });

  await t.test("lot page: movement links are the ones the viewer can open", async () => {
    const all = await pageLinks(t1.id, admin);
    for (const h of [`/production/${pbIn.id}`, `/production/${pbOut.id}`, `/issue-slips/${slipIn.id}`, `/issue-slips/${slipOut.id}`]) assert.ok(all.has(h), `admin: ${h}`);
    for (const viewer of [dh, operator]) {
      const mine = await pageLinks(t1.id, viewer);
      assert.deepEqual([...mine].sort(), [`/issue-slips/${slipIn.id}`, `/production/${pbIn.id}`].sort(), `${viewer.role}: only the in-scope records`);
    }
    const b = await lot("R5-B");
    const adminB = await pageLinks(b.id, admin);
    assert.ok(adminB.has(`/jobwork/${jw1}`) && adminB.has(`/grn/${grn1}`) && adminB.has(`/grn/${reworkGrn}`));
    assert.equal((await pageLinks(b.id, dh)).size, 0, "no jobwork / GRN pages for a head");
    const e1 = await lot("R5-E1");
    assert.ok((await pageLinks(e1.id, admin)).has(`/jobwork/${legacyJw}`), "JOBWORK_IN links the challan");
    assert.ok(reworkVwoId > 0);
  });
});
