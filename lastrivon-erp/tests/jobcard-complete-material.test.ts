import assert from "node:assert/strict";
import { after, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<unknown>): Promise<CallResult> {
  try {
    const response = await promise;
    if (response instanceof Response) return { status: response.status, body: await response.json() };
    return { status: 200, body: response };
  } catch (error) {
    if (error instanceof Response) return { status: error.status, body: await error.json() };
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}

async function createContext() {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  const u = await prisma.user.create({ data: { email: "admin@jc-done.test", name: "admin", passwordHash: "x", role: "ADMIN" } });
  const admin: SessionUser = { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId };
  const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
  const item = (code: string, data: Record<string, unknown> = {}) =>
    prisma.item.create({ data: { code, name: `${code} name`, uomId: nos.id, ...data } as never });
  return { db, prisma, admin, item };
}

// One migrated database per file: src/lib/db.ts binds its client at first import.
let shared: ReturnType<typeof createContext> | null = null;
after(async () => {
  if (shared) await (await shared).db.cleanup();
});

it("completing a jobcard closes its open material requirements and releases the stock held for it", async () => {
  const { prisma, admin, item } = await (shared ??= createContext());
  const api = await import("../src/server/api/materialRequirements");
  const res = await import("../src/lib/reservations");
  const { runAction } = await import("../src/server/api/actions");

  const store = await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material store" } });
  const fg = await item("FG-BRACKET", { type: "FINISHED" });
  const bar = await item("RM-FLAT");
  const bolt = await item("HW-M10");
  for (const stocked of [bar, bolt]) {
    await prisma.stockLedger.create({ data: { itemId: stocked.id, warehouseId: store.id, date: new Date(), refType: "OPENING", qtyIn: 100, qtyOut: 0, balance: 0 } });
  }
  const bom = await prisma.bom.create({
    data: { code: "BOM-BRACKET", name: "Bracket", finishedItemId: fg.id, items: { create: [{ itemId: bar.id, qty: 2, sequence: 1 }] } },
  });

  // An open MR with reserved stock, plus a hold placed on the jobcard itself.
  const jc = await prisma.jobcard.create({
    data: { number: "JC-T-00001", date: new Date(), itemId: fg.id, itemDescription: "Bracket", qtyOrdered: 5, qtyProduced: 5, status: "IN_PROGRESS", bomId: bom.id },
  });
  const mr = ok(await call(api.createRequirement({ bomId: bom.id, qty: 5, jobcardId: jc.id }, admin)));
  assert.equal(ok(await call(api.requirementAction(mr.id, "reserve", {}, admin))).reserved, 10);
  await prisma.$transaction((tx) => res.reserve(tx, { itemId: bolt.id, qty: 8, refType: "JOBCARD", refId: jc.id }, admin));
  assert.equal(await res.availableToPromise(bar.id, null, prisma), 90);
  assert.equal(await res.availableToPromise(bolt.id, null, prisma), 92);

  ok(await call(runAction("jobcards", jc.id, "complete", undefined, {}, admin)));
  const closed = await prisma.materialRequirement.findUniqueOrThrow({ where: { id: mr.id } });
  assert.equal(closed.status, "CLOSED", "finished work closes the MR; a cancelled one would reopen project planning");
  assert.match(String(closed.cancelReason), /JC-T-00001 completed/);
  assert.equal(await prisma.stockReservation.count({ where: { status: "ACTIVE" } }), 0);
  assert.equal(await res.availableToPromise(bar.id, null, prisma), 100);
  assert.equal(await res.availableToPromise(bolt.id, null, prisma), 100);
  const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Jobcard", entityId: jc.id, action: "COMPLETE" } });
  assert.deepEqual(JSON.parse(String(audit.details)), { materialRequirementsClosed: [mr.number], jobcardReservationsReleased: 1 });
  assert.equal(await prisma.auditLog.count({ where: { entity: "MaterialRequirement", entityId: mr.id, action: "CLOSE" } }), 1);

  // Nothing to free: completion and its audit row are exactly as before.
  const plain = await prisma.jobcard.create({
    data: { number: "JC-T-00002", date: new Date(), itemId: fg.id, itemDescription: "Bracket", qtyOrdered: 1, qtyProduced: 1, status: "IN_PROGRESS" },
  });
  ok(await call(runAction("jobcards", plain.id, "complete", undefined, {}, admin)));
  const plainAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Jobcard", entityId: plain.id, action: "COMPLETE" } });
  assert.equal(plainAudit.details, null);
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: plain.id } })).status, "COMPLETED");
});

it("cancelling a completed production batch un-marks its bay issue-slip lines and reverses its variance journal", async () => {
  const { prisma, admin, item } = await (shared ??= createContext());
  const { cancelProductionBatch } = await import("../src/server/api/productionCancel");
  const { postJournal } = await import("../src/lib/journal");
  const { postMovement } = await import("../src/lib/stock");
  const { businessDay } = await import("../src/lib/format");
  const day = businessDay();

  const bay = await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Shop-floor bay" } });
  const fgStore = await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods store" } });
  await prisma.account.create({ data: { code: "1300", name: "Stock", type: "ASSET" } });
  await prisma.account.create({ data: { code: "5150", name: "Production variance", type: "EXPENSE" } });
  const fg = await item("FG-COVER", { type: "FINISHED" });
  const sheet = await item("RM-SHEET");
  const jc = await prisma.jobcard.create({
    data: { number: "JC-T-00003", date: new Date(), itemId: fg.id, itemDescription: "Cover", qtyOrdered: 5, qtyProduced: 5, status: "IN_PROGRESS" },
  });
  const batch = await prisma.productionBatch.create({
    data: { number: "PB-T-00001", date: new Date(), itemId: fg.id, qtyPlanned: 5, qtyProduced: 5, jobcardId: jc.id, status: "COMPLETED", completedAt: new Date() },
  });
  // Completed the way productionFlow posts it: 10 sheets out of the bay (marked consumed on the
  // work order's issue slip), 5 covers into the FG store, and a variance journal.
  const slip = await prisma.issueSlip.create({
    data: { number: "IS-T-00001", date: new Date(), warehouseId: bay.id, bay: "BAY-01", jobcardId: jc.id, status: "ISSUED", lines: { create: [{ itemId: sheet.id, qty: 12, qtyConsumed: 10 }] } },
    include: { lines: true },
  });
  await postMovement({ itemId: sheet.id, warehouseId: bay.id, date: day, refType: "OPENING", qtyIn: 10 });
  await postMovement({ itemId: sheet.id, warehouseId: bay.id, date: day, refType: "PRODUCTION_CONSUME", refId: batch.id, refNo: batch.number, qtyOut: 10 });
  await postMovement({ itemId: fg.id, warehouseId: fgStore.id, date: day, refType: "PRODUCTION_IN", refId: batch.id, refNo: batch.number, qtyIn: 5 });
  const variance = await postJournal(day, `Production ${batch.number} variance: output above consumed value`, [
    { accountCode: "1300", debit: 40 }, { accountCode: "5150", credit: 40 },
  ]);

  ok(await call(cancelProductionBatch(batch.id, { reason: "Wrong drawing revision" }, admin)));
  const line = await prisma.issueSlipLine.findUniqueOrThrow({ where: { id: slip.lines[0].id } });
  assert.equal(Number(line.qtyConsumed), 0, "the bay material is open on the slip again");
  const reversal = await prisma.journalEntry.findFirstOrThrow({ where: { reversalOfId: variance.id } });
  assert.equal(reversal.narration, `Production ${batch.number} variance reversed (batch cancelled)`);
  const audit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "ProductionBatch", entityId: batch.id, action: "CANCEL" } });
  const details = JSON.parse(String(audit.details));
  assert.equal(details.bayUnmarked.length, 1);
  assert.match(details.bayUnmarked[0], /^IS-T-00001: 10\b/);
  assert.equal(details.productionVarianceReversal, reversal.number);
});
