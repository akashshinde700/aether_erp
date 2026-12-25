/**
 * Round 3 · B8b fgReceiptQc — production completion gates (scrap, operation sequence, over-production
 * cap, bay reconciliation), finished-goods receipt into QC hold with a FINAL gate QC, and the
 * PRODUCTION disposition branch (release / rework / scrap, POST /quality/:id/disposition, lazy posting).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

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
function ok(result: CallResult, message?: string): Json {
  assert.ok(result.status >= 200 && result.status < 300, `${message ? `${message}: ` : ""}expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number, pattern?: RegExp): Json {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "an error message is returned");
  if (pattern) assert.match(String(result.body.error), pattern);
  return result.body;
}

let db: TestDb;
let prisma: PrismaClient;
let actions: typeof import("../src/server/api/actions");
let documents: typeof import("../src/server/api/documents");
let misc: typeof import("../src/server/api/misc");
let flow: typeof import("../src/server/api/productionFlow");
let ext: typeof import("../src/server/api/ext/production");
let grnFlow: typeof import("../src/server/api/grnFlow");
let qcGate: typeof import("../src/lib/qcGate");
let branch: typeof import("../src/lib/qcGate/production");
let stock: typeof import("../src/lib/stock");
let lots: typeof import("../src/server/api/lots");
let today: string;
let DAY: Date;
let companyId: number;
const users = {} as Record<"admin" | "manager" | "staff" | "qc" | "operator", SessionUser>;
const wh = {} as Record<"rm" | "bay" | "fg" | "qc", number>;
const req = {} as NextRequest;

before(async () => {
  db = await setupPrismaTestDb();
  prisma = db.prisma;
  actions = await import("../src/server/api/actions");
  documents = await import("../src/server/api/documents");
  misc = await import("../src/server/api/misc");
  flow = await import("../src/server/api/productionFlow");
  ext = await import("../src/server/api/ext/production");
  grnFlow = await import("../src/server/api/grnFlow");
  qcGate = await import("../src/lib/qcGate");
  branch = await import("../src/lib/qcGate/production");
  stock = await import("../src/lib/stock");
  lots = await import("../src/server/api/lots");
  const { todayISO } = await import("../src/lib/format");
  today = todayISO();
  DAY = new Date(`${today}T00:00:00.000Z`);
  const mk = async (email: string, role: string): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role: role as never } });
    return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId };
  };
  users.admin = await mk("admin@fgqc.test", "ADMIN");
  users.manager = await mk("manager@fgqc.test", "MANAGER");
  users.staff = await mk("staff@fgqc.test", "STAFF");
  users.qc = await mk("inspector@fgqc.test", "STAFF");
  users.operator = await mk("operator@fgqc.test", "OPERATOR");
  await prisma.userGrant.create({ data: { userId: users.qc.id, grant: "QC_SIGNOFF" as never, grantedById: users.admin.id } });
  companyId = (await prisma.company.create({ data: { name: "Demo Works", gstin: "27ABCDE1234F1Z0" } })).id;
  for (const [key, code, kind] of [["rm", "WH-RM", "STORE"], ["bay", "WH-BAY", "WIP"], ["fg", "WH-FG", "STORE"], ["qc", "WH-QC", "QC_HOLD"]] as const) {
    wh[key] = (await prisma.warehouse.create({ data: { code, name: `${code} store`, kind: kind as never } })).id;
  }
  const expenses = await prisma.account.create({ data: { code: "5000", name: "Expenses", type: "EXPENSE", isGroup: true } });
  await prisma.account.create({ data: { code: "1300", name: "Stock in Hand", type: "ASSET" } });
  assert.ok(expenses.id);
});
after(async () => {
  await db?.cleanup();
});

const flags = (data: Record<string, unknown>) => prisma.company.update({ where: { id: companyId }, data: data as never });
const resetFlags = () => flags({ enforceQcGate: false, enforceOperationSequence: false, productionTolerancePct: 10, booksLockedUntil: null });
const item = (code: string, data: Record<string, unknown> = {}) => prisma.item.create({ data: { code, name: `${code} name`, ...data } as never });
const opening = (itemId: number, warehouseId: number, qty: number) =>
  stock.postMovement({ itemId, warehouseId, date: DAY, refType: "OPENING", qtyIn: qty, notes: "Opening stock" });
async function onHand(itemId: number, warehouseId: number): Promise<number> {
  const agg = await prisma.stockLedger.aggregate({ where: { itemId, warehouseId }, _sum: { qtyIn: true, qtyOut: true } });
  return Math.round((Number(agg._sum.qtyIn ?? 0) - Number(agg._sum.qtyOut ?? 0)) * 1000) / 1000;
}
/** FG = 2 × RM (BOM-<sfx>), 200 RM in the store. */
async function family(sfx: string, fgData: Record<string, unknown> = {}) {
  const fg = await item(`FG-${sfx}`, { type: "FINISHED", ...fgData });
  const rm = await item(`RM-${sfx}`, { type: "RAW_MATERIAL" });
  const bom = await prisma.bom.create({ data: { code: `BOM-${sfx}`, name: `${sfx} standard`, finishedItemId: fg.id, items: { create: [{ itemId: rm.id, qty: 2 }] } } });
  await opening(rm.id, wh.rm, 200);
  return { fg, rm, bom };
}
let jcSeq = 0;
function jobcard(data: { itemId?: number | null; bomId?: number | null; qty: number }) {
  jcSeq += 1;
  return prisma.jobcard.create({
    data: {
      number: `JC-FQ-${String(jcSeq).padStart(4, "0")}`, date: DAY, itemDescription: "Test work order", qtyOrdered: data.qty,
      itemId: data.itemId ?? null, bomId: data.bomId ?? null, status: "IN_PROGRESS" as never, releasedAt: new Date(),
    },
  });
}
async function newBatch(f: { fg: { id: number }; bom: { id: number } }, qtyPlanned: number, jobcardId: number | null = null, user: SessionUser = users.admin): Promise<number> {
  const created = ok(await call(documents.createDoc("production", { date: today, itemId: f.fg.id, bomId: f.bom.id, qtyPlanned, ...(jobcardId ? { jobcardId } : {}) }, user)), "create batch");
  return Number(created.id);
}
/** Completion body: every material consumed as planned (or `consumed`) from `from`. */
async function body(batchId: number, opts: { good?: number; rejected?: number; from?: number; consumed?: number; extra?: Record<string, unknown> } = {}) {
  const materials = await prisma.productionMaterial.findMany({ where: { batchId }, orderBy: { id: "asc" } });
  const consumedQty = (planned: number) => (opts.consumed === undefined ? planned : opts.consumed);
  return {
    ...(opts.good !== undefined ? { qtyProduced: opts.good } : {}),
    ...(opts.rejected !== undefined ? { qtyRejected: opts.rejected } : {}),
    consumed: Object.fromEntries(materials.map((m) => [String(m.id), consumedQty(Number(m.qtyPlanned))])),
    warehouses: { ...Object.fromEntries(materials.map((m) => [String(m.id), opts.from ?? wh.rm])), finished: wh.fg },
    consumptionReasons: Object.fromEntries(materials.map((m) => [String(m.id), opts.consumed !== undefined && opts.consumed !== Number(m.qtyPlanned) ? "Measured at the machine" : ""])),
    ...(opts.extra ?? {}),
  };
}
const complete = (id: number, b: Record<string, unknown>, user: SessionUser = users.staff) =>
  call(actions.runAction("production", id, "complete", undefined, b, user));
const rework = (id: number, b: Record<string, unknown>, user: SessionUser = users.staff) =>
  call(actions.runAction("production", id, "rework", undefined, b, user));
const decide = (qcId: number, b: Record<string, unknown>, user: SessionUser = users.qc) =>
  call(grnFlow.recordQualityResult(qcId, b, user));
const dispose = (qcId: number, b: Record<string, unknown>, user: SessionUser = users.qc) =>
  call(ext.productionExt.post!(req, ["quality", String(qcId), "disposition"], b, user) as Promise<Response>);
const qcStatus = (batchId: number, user: SessionUser = users.staff) =>
  call(ext.productionExt.get!(req, ["production", String(batchId), "qc-status"], user) as Promise<Response>);
const completionInfo = (batchId: number, user: SessionUser = users.staff) =>
  call(ext.productionExt.get!(req, ["production", String(batchId), "completion-info"], user) as Promise<Response>);
const finalQc = (batchId: number) => prisma.qualityCheck.findFirstOrThrow({ where: { productionBatchId: batchId, stage: "FINAL" }, orderBy: { id: "desc" } });
const ledger = (batchId: number, refType: string) => prisma.stockLedger.findMany({ where: { refId: batchId, refType }, orderBy: { id: "asc" } });
const batchRow = (id: number) => prisma.productionBatch.findUniqueOrThrow({ where: { id } });
const n = (v: unknown) => Number(v ?? 0);

describe("production completion (flags off)", () => {
  it("keeps the legacy completion: good into the finished store, rejected out of stock, no journal", async () => {
    await resetFlags();
    const f = await family("LEG");
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 });
    const id = await newBatch(f, 10, jc.id);
    const res = ok(await complete(id, await body(id, { good: 8, rejected: 2 })));
    assert.equal(res.qualityCheck, null);
    assert.equal(res.holdWarehouse, null);
    const b = await batchRow(id);
    assert.equal(b.status, "COMPLETED");
    assert.deepEqual([n(b.qtyProduced), n(b.qtyRejected), n(b.qtyAccepted), n(b.qtyQcPending), n(b.qtyScrap)], [8, 2, 8, 0, 0]);
    assert.equal(await onHand(f.fg.id, wh.fg), 8);
    assert.equal(await onHand(f.fg.id, wh.qc), 0);
    assert.equal(await prisma.qualityCheck.count({ where: { productionBatchId: id } }), 0);
    assert.equal(await prisma.journalEntry.count(), 0, "production stays value-neutral");
    const j = await prisma.jobcard.findUniqueOrThrow({ where: { id: jc.id } });
    assert.deepEqual([n(j.qtyProduced), n(j.qtyRejected)], [8, 2]);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entity: "ProductionBatch", entityId: id, action: "COMPLETE_ACTUAL" } });
    assert.match(String(log.details ?? ""), /WH-FG/);
    // The rejected quantity stays reworkable through the rework route.
    const rw = ok(await rework(id, { qtyPlanned: 2, reason: "Re-machine the two oversize bores" }), "rework");
    assert.equal(rw.reworkOfBatchId, id);
    const child = await prisma.productionBatch.findUniqueOrThrow({ where: { id: rw.id }, include: { materials: true } });
    assert.equal(child.status, "PLANNED");
    assert.equal(n(child.materials[0].qtyPlanned), 4, "rework materials come from the BOM");
  });

  it("keeps the rework route's guard and labels", async () => {
    await resetFlags();
    const f = await family("RWG");
    const id = await newBatch(f, 4);
    rejected(await rework(id, { qtyPlanned: 1 }), 422, /A production rework reason is required/);
    rejected(await rework(id, { qtyPlanned: 1, reason: "Too early" }), 409, /Only a completed batch can have linked rework/);
    ok(await complete(id, await body(id, { good: 4 })));
    rejected(await rework(id, { qtyPlanned: 1, reason: "Nothing rejected" }), 422, /This batch has no rejected quantity to rework/);
  });

  it("requires a scrap reason and keeps scrap within the rejected quantity", async () => {
    await resetFlags();
    const f = await family("SCR");
    const id = await newBatch(f, 5);
    rejected(await complete(id, await body(id, { good: 3, rejected: 2, extra: { qtyScrap: 3, scrapReason: "Cracked" } })), 422, /cannot be more than the rejected quantity/);
    rejected(await complete(id, await body(id, { good: 3, rejected: 2, extra: { qtyScrap: 1 } })), 422, /scrap reason/);
    rejected(await complete(id, await body(id, { good: 3, rejected: 2, extra: { qtyScrap: "abc", scrapReason: "Cracked" } })), 422, /Scrap quantity/);
    rejected(await complete(id, await body(id, { good: 3, rejected: 2, extra: { qtyScrap: -1, scrapReason: "Cracked" } })), 422, /Scrap quantity cannot be negative/);
    assert.equal((await batchRow(id)).status, "PLANNED", "a refused completion posts nothing");
    ok(await complete(id, await body(id, { good: 3, rejected: 2, extra: { qtyScrap: 1, scrapReason: "Cracked during facing" } })));
    const b = await batchRow(id);
    assert.deepEqual([n(b.qtyRejected), n(b.qtyScrap), b.scrapReason], [2, 1, "Cracked during facing"]);
    assert.equal(await onHand(f.fg.id, wh.fg), 3, "scrap never entered stock: nothing is posted for it");
    assert.equal((await ledger(id, "QC_SCRAP_OUT")).length, 0);
    assert.deepEqual(await flow.reworkRoomFor(prisma, b), { reworkable: 1, planned: 0, remaining: 1 });
    rejected(await rework(id, { qtyPlanned: 2, reason: "Rework the rest" }), 422, /Rework quantity must be between 0 and 1/);
    ok(await rework(id, { qtyPlanned: 1, reason: "Rework the rest" }));
  });

  it("caps good output at the work order quantity plus tolerance (rework batches exempt)", async () => {
    await resetFlags();
    const f = await family("CAP");
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 });
    const a = await newBatch(f, 7, jc.id);
    ok(await complete(a, await body(a, { good: 6, rejected: 1 })));
    const b = await newBatch(f, 4, jc.id);
    const infoB = ok(await completionInfo(b));
    assert.deepEqual([infoB.cap.basis, infoB.cap.cap, infoB.cap.alreadyGood, infoB.cap.maxGood, infoB.canOverride], ["JOBCARD", 11, 6, 5, false]);
    const over = rejected(await complete(b, await body(b, { good: 6, extra: { outputReason: "Extra block from the bar end" } })), 422, /Over-production: JC-FQ-\d+ is for 10; with this batch 12 good would be received, above the cap of 11/);
    assert.equal(over.code, "OVER_PRODUCTION");
    assert.equal(over.maxGood, 5);
    rejected(await complete(b, await body(b, { good: 6, extra: { outputReason: "ok" } }), users.manager), 422, /give an over-production reason/);
    assert.equal((await batchRow(b)).status, "PLANNED");
    ok(await complete(b, await body(b, { good: 6, extra: { outputReason: "ok", overrideReason: "Customer accepted one extra block" } }), users.manager));
    assert.match(String((await batchRow(b)).notes), /Over-production approved by manager: 12 good against 10 \(cap 11\)\. Reason: Customer accepted one extra block/);
    // Rework output replaces rejected pieces and is outside the cap.
    const rw = ok(await rework(a, { qtyPlanned: 1, reason: "Re-face the rejected block" }));
    ok(await complete(rw.id, await body(rw.id, { good: 1 })), "rework completes above the cap");
    // Without a work order the batch is measured against its own plan.
    const solo = await newBatch(f, 5);
    rejected(await complete(solo, await body(solo, { good: 6, extra: { outputReason: "Extra block" } })), 422, /is planned for 5; 6 good is above the cap of 5\.5/);
    await flags({ productionTolerancePct: 20 });
    ok(await complete(solo, await body(solo, { good: 6, extra: { outputReason: "Extra block" } })), "a 20% tolerance allows 6");
    await resetFlags();
  });

  it("blocks completion under the operation-sequence flag while operations are open", async () => {
    await resetFlags();
    const f = await family("SEQ");
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 5 });
    await prisma.jobcardOperation.create({ data: { jobcardId: jc.id, sequence: 1, processName: "Turning", status: "COMPLETED" as never } });
    const milling = await prisma.jobcardOperation.create({ data: { jobcardId: jc.id, sequence: 2, processName: "Milling", status: "IN_PROGRESS" as never } });
    const id = await newBatch(f, 5, jc.id);
    // Flag off: the round-2 order (output before the operations finish) still works for other batches.
    await flags({ enforceOperationSequence: true });
    const info = ok(await completionInfo(id));
    assert.equal(info.sequence.blocked, true);
    const blocked = rejected(await complete(id, await body(id, { good: 5 })), 409, /Finish the operations of JC-FQ-\d+ before receiving its output — Finish operation 2 \(Milling\) first/);
    assert.equal(blocked.code, "OPERATIONS_OPEN");
    assert.equal(blocked.blockers[0].sequence, 2);
    await prisma.jobcardOperation.update({ where: { id: milling.id }, data: { status: "SKIPPED" as never } });
    ok(await complete(id, await body(id, { good: 5 })), "skipped operations count as done");
    await resetFlags();
  });
});

describe("bay reconciliation", () => {
  it("marks bay consumption FIFO on the work order's open issue slips, so the slip never consumes it again", async () => {
    await resetFlags();
    const f = await family("BAY");
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 });
    const s1 = ok(await call(misc.createIssueSlip({ date: today, warehouseId: wh.rm, bay: "BAY-01", jobcardId: jc.id, lines: [{ itemId: f.rm.id, qty: 8 }] }, users.staff)), "slip 1");
    const s2 = ok(await call(misc.createIssueSlip({ date: today, warehouseId: wh.rm, bay: "BAY-01", jobcardId: jc.id, lines: [{ itemId: f.rm.id, qty: 10 }] }, users.staff)), "slip 2");
    assert.equal(await onHand(f.rm.id, wh.bay), 18);
    const id = await newBatch(f, 6, jc.id);
    const info = ok(await completionInfo(id));
    assert.equal(info.bay.openByMaterial[0].openOnSlips, 18);
    const res = ok(await complete(id, await body(id, { good: 6, from: wh.bay })));
    assert.deepEqual(res.bayConsumption.map((m: Json) => [m.slipId, m.qty]), [[s1.id, 8], [s2.id, 4]]);
    const line = (slipId: number) => prisma.issueSlipLine.findFirstOrThrow({ where: { slipId } });
    assert.equal(n((await line(s1.id)).qtyConsumed), 8);
    assert.equal(n((await line(s2.id)).qtyConsumed), 4);
    assert.equal((await prisma.issueSlip.findUniqueOrThrow({ where: { id: s1.id } })).status, "ISSUED", "slips stay issued (a cancel can undo the marks)");
    assert.equal(await onHand(f.rm.id, wh.bay), 6);
    // Consuming the slips afterwards takes only what is still open: no double consumption.
    ok(await call(actions.runAction("issue-slips", s2.id, "consume", undefined, {}, users.staff)), "consume slip 2");
    const bayConsume = await prisma.stockLedger.findMany({ where: { refId: s2.id, refType: "BAY_CONSUME" } });
    assert.deepEqual(bayConsume.map((r) => n(r.qtyOut)), [6]);
    ok(await call(actions.runAction("issue-slips", s1.id, "consume", undefined, {}, users.staff)), "consume slip 1 (nothing open)");
    assert.equal(await prisma.stockLedger.count({ where: { refId: s1.id, refType: "BAY_CONSUME" } }), 0);
    assert.equal(await onHand(f.rm.id, wh.bay), 0);
  });

  it("does not mark slips for store consumption, and unmarks bay consumption newest line first", async () => {
    await resetFlags();
    const f = await family("BAYU");
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 });
    const s1 = ok(await call(misc.createIssueSlip({ date: today, warehouseId: wh.rm, bay: "BAY-01", jobcardId: jc.id, lines: [{ itemId: f.rm.id, qty: 6 }] }, users.staff)));
    const s2 = ok(await call(misc.createIssueSlip({ date: today, warehouseId: wh.rm, bay: "BAY-01", jobcardId: jc.id, lines: [{ itemId: f.rm.id, qty: 6 }] }, users.staff)));
    const fromStore = await newBatch(f, 2, jc.id);
    const r1 = ok(await complete(fromStore, await body(fromStore, { good: 2 })));
    assert.deepEqual(r1.bayConsumption, [], "WH-RM consumption leaves the slips alone");
    const fromBay = await newBatch(f, 4, jc.id);
    ok(await complete(fromBay, await body(fromBay, { good: 4, from: wh.bay })));
    const line = (slipId: number) => prisma.issueSlipLine.findFirstOrThrow({ where: { slipId } });
    assert.deepEqual([n((await line(s1.id)).qtyConsumed), n((await line(s2.id)).qtyConsumed)], [6, 2]);
    const undone = await prisma.$transaction((tx) => flow.unmarkBayConsumptionTx(tx, { id: fromBay, jobcardId: jc.id }));
    assert.deepEqual(undone.map((m) => [m.slipId, m.qty]), [[s2.id, 2], [s1.id, 6]]);
    assert.deepEqual([n((await line(s1.id)).qtyConsumed), n((await line(s2.id)).qtyConsumed)], [0, 0]);
  });
});

describe("finished goods into QC hold", () => {
  it("leaves gate-free items and the flag-off path as they were", async () => {
    await resetFlags();
    const plain = await family("FREE");
    const gated = await family("OFF", { qcRequired: true });
    await flags({ enforceQcGate: true });
    const p = await newBatch(plain, 3);
    ok(await complete(p, await body(p, { good: 3 })));
    assert.equal(await onHand(plain.fg.id, wh.fg), 3);
    assert.equal(n((await batchRow(p)).qtyAccepted), 3);
    assert.equal(await prisma.qualityCheck.count({ where: { productionBatchId: p } }), 0);
    await flags({ enforceQcGate: false });
    const g = await newBatch(gated, 3);
    ok(await complete(g, await body(g, { good: 3 })));
    assert.equal(await onHand(gated.fg.id, wh.fg), 3, "flag off: a QC-required item still goes straight to the finished store");
    assert.equal(await prisma.qualityCheck.count({ where: { productionBatchId: g } }), 0);
  });

  it("posts gated output into WH-QC with a FINAL QC, and a PASS releases it to the finished store", async () => {
    await resetFlags();
    await flags({ enforceQcGate: true });
    const f = await family("GATE", { qcRequired: true, standardCost: 500 });
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 });
    const id = await newBatch(f, 10, jc.id);
    const info = ok(await completionInfo(id));
    assert.deepEqual([info.gate.gated, info.gate.lotTracked, info.gate.holdWarehouse], [true, false, "WH-QC"]);
    const res = ok(await complete(id, await body(id, { good: 9, rejected: 1 })));
    assert.match(res.qualityCheck.number, /^QC-\d{2}-\d{5}$/);
    assert.equal(res.holdWarehouse, "WH-QC");
    assert.equal(await onHand(f.fg.id, wh.qc), 9);
    assert.equal(await onHand(f.fg.id, wh.fg), 0, "nothing reaches the finished store before QC");
    const b = await batchRow(id);
    assert.deepEqual([n(b.qtyQcPending), n(b.qtyAccepted), b.finishedWarehouseId], [9, 0, wh.fg]);
    const qc = await finalQc(id);
    assert.deepEqual([qc.result, qc.stage, qc.autoCreated, qc.refType, qc.refNo, qc.jobcardId, n(qc.inspectedQty)], ["PENDING", "FINAL", true, "PRODUCTION", b.number, jc.id, 9]);
    assert.ok(await prisma.notification.findFirst({ where: { userId: users.qc.id, link: `/quality/${qc.id}` } }), "QC sign-off holders are told");
    const status = ok(await qcStatus(id));
    assert.deepEqual([status.inspectionPending, status.dispositionPending, status.outputWarehouse.code, status.outputWarehouse.held], [true, false, "WH-QC", true]);

    rejected(await decide(qc.id, { result: "PASS" }, users.staff), 403, /QC sign-off/);
    const passed = ok(await decide(qc.id, { result: "PASS" }));
    assert.equal(passed.disposition, "POSTED");
    assert.deepEqual((await ledger(id, "QC_RELEASE_OUT")).map((r) => [r.warehouseId, n(r.qtyOut)]), [[wh.qc, 9]]);
    assert.deepEqual((await ledger(id, "QC_RELEASE_IN")).map((r) => [r.warehouseId, n(r.qtyIn)]), [[wh.fg, 9]]);
    assert.equal(await onHand(f.fg.id, wh.qc), 0);
    assert.equal(await onHand(f.fg.id, wh.fg), 9);
    const after = await batchRow(id);
    assert.deepEqual([n(after.qtyQcPending), n(after.qtyAccepted), n(after.qtyRework), n(after.qtyScrap)], [0, 9, 0, 0]);
    assert.equal(await prisma.journalEntry.count(), 0, "a release moves quantity only");
    assert.ok(await prisma.auditLog.findFirst({ where: { entity: "ProductionBatch", entityId: id, action: "QC_DISPOSITION" } }));

    // Idempotent: a second post is a no-op.
    const rows = await prisma.stockLedger.count();
    const again = await prisma.$transaction((tx) => qcGate.postQcDisposition(tx, qc.id, users.qc));
    assert.equal(again.status, "ALREADY_POSTED");
    assert.deepEqual(await flow.settleProductionDispositions([id], users.qc), []);
    assert.equal(await prisma.stockLedger.count(), rows);
    rejected(await dispose(qc.id, { reworkQty: 1, reason: "Late split" }), 409, /already posted/);
  });

  it("holds a rejected quantity until its split is recorded, then posts rework, scrap and the scrap write-off", async () => {
    await resetFlags();
    await flags({ enforceQcGate: true });
    const f = await family("SPLIT", { qcRequired: true, standardCost: 500 });
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 10 });
    const id = await newBatch(f, 10, jc.id);
    ok(await complete(id, await body(id, { good: 10 })));
    const qc = await finalQc(id);
    const failed = ok(await decide(qc.id, { result: "FAIL", acceptedQty: 6, rejectedQty: 4, remarks: "Porosity on the sealing face" }));
    assert.equal(failed.disposition, "PENDING", "no split yet: the disposition waits");
    assert.equal(await onHand(f.fg.id, wh.qc), 10, "nothing moves while the disposition is pending");
    const pendingStatus = ok(await qcStatus(id));
    assert.equal(pendingStatus.dispositionPending, true);
    assert.equal(pendingStatus.qualityChecks[0].status, "DISPOSITION_PENDING");
    assert.match(pendingStatus.qualityChecks[0].pendingReason, /still needs its disposition/);

    rejected(await dispose(qc.id, { reworkQty: 3, scrapQty: 1, reason: "Porosity" }, users.staff), 403, /QC sign-off/);
    rejected(await dispose(qc.id, { reworkQty: 3, scrapQty: 2, reason: "Porosity" }), 422, /more than the rejected quantity/);
    rejected(await dispose(qc.id, { reworkQty: 2, scrapQty: 1, reason: "Porosity" }), 422, /1 of the rejected 4 has no disposition/);
    rejected(await dispose(qc.id, { reworkQty: 3, scrapQty: 1 }), 422, /reason/);
    rejected(await dispose(qc.id, { rejectDisposition: "RETURN_TO_VENDOR", reason: "Porosity" }), 422, /Return to vendor does not apply/);
    rejected(await dispose(qc.id, { reworkQty: "x", reason: "Porosity" }), 422, /Rework quantity/);
    const done = ok(await dispose(qc.id, { reworkQty: 3, scrapQty: 1, reason: "Porosity on two faces" }));
    assert.deepEqual([done.disposition, done.reworkQty, done.scrapQty], ["POSTED", 3, 1]);

    assert.deepEqual((await ledger(id, "QC_RELEASE_OUT")).map((r) => [r.warehouseId, n(r.qtyOut)]), [[wh.qc, 6]]);
    assert.deepEqual((await ledger(id, "QC_RELEASE_IN")).map((r) => [r.warehouseId, n(r.qtyIn)]), [[wh.fg, 6]]);
    assert.deepEqual((await ledger(id, "QC_REWORK_OUT")).map((r) => [r.warehouseId, n(r.qtyOut)]), [[wh.qc, 3]]);
    assert.deepEqual((await ledger(id, "QC_SCRAP_OUT")).map((r) => [r.warehouseId, n(r.qtyOut)]), [[wh.qc, 1]]);
    assert.equal(await onHand(f.fg.id, wh.qc), 0);
    assert.equal(await onHand(f.fg.id, wh.fg), 6);
    assert.equal(await prisma.warehouse.count({ where: { code: "WH-REJ" } }), 0, "scrap is not moved into a rejection store");

    const journals = await prisma.journalEntry.findMany({ include: { lines: { include: { account: true } } } });
    assert.equal(journals.length, 1);
    assert.deepEqual(
      journals[0].lines.map((l) => [l.account.code, n(l.debit), n(l.credit)]).sort(),
      [["1300", 0, 500], ["5060", 500, 0]],
      "scrap at the FG valuation: Dr 5060 / Cr 1300",
    );

    const b = await batchRow(id);
    assert.deepEqual([n(b.qtyQcPending), n(b.qtyAccepted), n(b.qtyRework), n(b.qtyScrap)], [0, 6, 3, 1]);
    assert.match(String(b.scrapReason), /QC-\d{2}-\d{5}: Porosity on two faces/);
    const j = await prisma.jobcard.findUniqueOrThrow({ where: { id: jc.id } });
    assert.deepEqual([n(j.qtyProduced), n(j.qtyRejected)], [6, 4], "the work order's good quantity drops by what QC rejected");
    const decided = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: qc.id } });
    assert.deepEqual([n(decided.reworkQty), n(decided.scrapQty), decided.rejectDisposition], [3, 1, "REWORK"]);
    assert.match(String(decided.remarks), /Disposition: Porosity on two faces/);

    // createReworkBatchTx made the linked rework batch from the BOM.
    const child = await prisma.productionBatch.findFirstOrThrow({ where: { reworkOfBatchId: id }, include: { materials: true } });
    assert.deepEqual([child.status, n(child.qtyPlanned), n(child.materials[0].qtyPlanned)], ["PLANNED", 3, 6]);
    assert.match(String(child.reworkReason), /^Final inspection QC-\d{2}-\d{5}: Porosity on two faces$/);
    assert.ok(await prisma.auditLog.findFirst({ where: { entity: "ProductionBatch", entityId: child.id, action: "CREATE_REWORK" } }));
    const room = await flow.reworkRoomFor(prisma, b);
    assert.deepEqual(room, { reworkable: 3, planned: 3, remaining: 0 });
    rejected(await rework(id, { qtyPlanned: 1, reason: "More rework" }), 422, /between 0 and 0/);

    // The rework batch's output is inspected again (FINAL QC on the rework batch, into WH-QC).
    ok(await complete(child.id, await body(child.id, { good: 3 })));
    assert.equal(await onHand(f.fg.id, wh.qc), 3);
    assert.equal((await finalQc(child.id)).result, "PENDING");
    // QC-scrapped pieces have to be made again: they do not count against the cap.
    const next = await newBatch(f, 1, jc.id);
    const cap = ok(await completionInfo(next)).cap;
    assert.deepEqual([cap.alreadyGood, cap.maxGood], [9, 2]);
  });

  it("applies a single-valued disposition from the result route (use as is, scrap)", async () => {
    await resetFlags();
    await flags({ enforceQcGate: true });
    const f = await family("ONE", { qcRequired: true, standardCost: 120 });
    const a = await newBatch(f, 5);
    ok(await complete(a, await body(a, { good: 5 })));
    const qa = await finalQc(a);
    const asIs = ok(await decide(qa.id, { result: "FAIL", acceptedQty: 4, rejectedQty: 1, rejectDisposition: "USE_AS_IS", remarks: "Cosmetic mark, customer concession" }));
    assert.equal(asIs.disposition, "POSTED");
    assert.equal(await onHand(f.fg.id, wh.fg), 5, "accepted as is: all of it is released");
    assert.deepEqual([n((await batchRow(a)).qtyAccepted), n((await batchRow(a)).qtyScrap)], [5, 0]);

    const journalsBefore = await prisma.journalEntry.count();
    const s = await newBatch(f, 2);
    ok(await complete(s, await body(s, { good: 2 })));
    const qs = await finalQc(s);
    ok(await decide(qs.id, { result: "FAIL", rejectedQty: 2, rejectDisposition: "SCRAP", remarks: "Wrong material grade" }));
    assert.deepEqual((await ledger(s, "QC_SCRAP_OUT")).map((r) => n(r.qtyOut)), [2]);
    assert.equal(await onHand(f.fg.id, wh.qc), 0);
    assert.equal(await prisma.journalEntry.count(), journalsBefore + 1);
    const je = await prisma.journalEntry.findFirstOrThrow({ orderBy: { id: "desc" } });
    assert.equal(n(je.totalDebit), 240);
    assert.equal(n((await batchRow(s)).qtyScrap), 2);
  });

  it("waits when the held stock is missing and posts lazily from production complete and qc-status", async () => {
    await resetFlags();
    await flags({ enforceQcGate: true });
    const f = await family("LAZY", { qcRequired: true });
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 20 });
    const one = await newBatch(f, 5, jc.id);
    ok(await complete(one, await body(one, { good: 5 })));
    const q1 = await finalQc(one);
    const move = (dir: "out" | "in", qty: number) => stock.postMovement({
      itemId: f.fg.id, warehouseId: wh.qc, date: DAY, refType: dir === "out" ? "TRANSFER_OUT" : "TRANSFER_IN", refNo: "TEST",
      ...(dir === "out" ? { qtyOut: qty } : { qtyIn: qty }),
    });
    await move("out", 5);
    const res = ok(await decide(q1.id, { result: "PASS" }));
    assert.equal(res.disposition, "PENDING", "the decision is recorded even though the stock is not there");
    const stuck = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: q1.id } });
    assert.deepEqual([stuck.result, stuck.dispositionPostedAt], ["PASS", null]);
    assert.match(ok(await qcStatus(one)).qualityChecks[0].pendingReason, /Only 0 FG-LAZY is in WH-QC/);
    await move("in", 5);

    // Completing another batch of the work order posts the waiting disposition first.
    const two = await newBatch(f, 5, jc.id);
    ok(await complete(two, await body(two, { good: 5 })));
    assert.ok((await prisma.qualityCheck.findUniqueOrThrow({ where: { id: q1.id } })).dispositionPostedAt, "posted lazily by production complete");
    assert.equal(await onHand(f.fg.id, wh.fg), 5);
    assert.equal(await onHand(f.fg.id, wh.qc), 5, "the second batch waits in QC hold");

    // The detail status posts it too (production writers only).
    const q2 = await finalQc(two);
    await move("out", 5);
    ok(await decide(q2.id, { result: "PASS" }));
    await move("in", 5);
    const viewed = ok(await qcStatus(two));
    assert.deepEqual(viewed.settled.map((s: Json) => [s.qcId, s.outcome]), [[q2.id, "POSTED"]]);
    assert.equal(viewed.dispositionPending, false);
    assert.equal(await onHand(f.fg.id, wh.fg), 10);
    // A retry through the disposition route is refused once posted.
    rejected(await dispose(q2.id, {}), 409, /already posted/);
  });

  it("keeps lot-tracked output in the finished store under the lot quarantine; PASS releases the lots", async () => {
    await resetFlags();
    await flags({ enforceQcGate: true });
    const f = await family("LOT", { qcRequired: true, lotTracked: true });
    const id = await newBatch(f, 4);
    const res = ok(await complete(id, await body(id, { good: 4 })));
    assert.equal(res.holdWarehouse, null);
    assert.equal(await onHand(f.fg.id, wh.fg), 4, "lot-tracked output stays in the finished store");
    assert.equal(await onHand(f.fg.id, wh.qc), 0);
    assert.equal(n((await batchRow(id)).qtyQcPending), 4);
    await prisma.$transaction((tx) => lots.produceLotsTx(tx, { batchId: id, output: { qty: 4 } }, users.admin));
    const lot = await prisma.inventoryLot.findFirstOrThrow({ where: { productionBatchId: id } });
    assert.equal(lot.status, "QUARANTINE");
    const qc = await finalQc(id);
    const passed = ok(await decide(qc.id, { result: "PASS" }));
    assert.deepEqual(passed.lotsReleased, [lot.lotNo]);
    assert.equal((await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lot.id } })).status, "RELEASED");
    assert.equal((await ledger(id, "QC_RELEASE_OUT")).length, 0, "nothing to move: the stock was never held");
    assert.deepEqual([n((await batchRow(id)).qtyAccepted), n((await batchRow(id)).qtyQcPending)], [4, 0]);
  });

  it("waits for the lots to be adjusted before taking rejected lot-tracked pieces out", async () => {
    await resetFlags();
    await flags({ enforceQcGate: true });
    const f = await family("LOTR", { qcRequired: true, lotTracked: true });
    const id = await newBatch(f, 4);
    ok(await complete(id, await body(id, { good: 4 })));
    await prisma.$transaction((tx) => lots.produceLotsTx(tx, { batchId: id, output: { qty: 4 } }, users.admin));
    const lot = await prisma.inventoryLot.findFirstOrThrow({ where: { productionBatchId: id } });
    const qc = await finalQc(id);
    const failed = ok(await decide(qc.id, { result: "FAIL", acceptedQty: 3, rejectedQty: 1, rejectDisposition: "REWORK", remarks: "Thread damaged" }));
    assert.equal(failed.disposition, "PENDING");
    const waiting = ok(await qcStatus(id));
    assert.match(waiting.qualityChecks[0].pendingReason, /recorded in lots in WH-FG — adjust those lots down/);
    await prisma.$transaction((tx) => lots.lotActionTx(tx, lot.id, "adjust", { qty: -1, reason: "Taken out for final-QC rework" }, users.admin));
    const retried = ok(await dispose(qc.id, {}));
    assert.equal(retried.disposition, "POSTED");
    assert.deepEqual((await ledger(id, "QC_REWORK_OUT")).map((r) => [r.warehouseId, n(r.qtyOut)]), [[wh.fg, 1]]);
    assert.equal(await onHand(f.fg.id, wh.fg), 3);
    const child = await prisma.productionBatch.findFirstOrThrow({ where: { reworkOfBatchId: id } });
    assert.equal(n(child.qtyPlanned), 1);
    assert.equal((await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lot.id } })).status, "QUARANTINE", "a failed check does not release lots (round-2 rule)");
  });
});

describe("split rules", () => {
  it("resolves the rejected quantity's split", () => {
    const q = (o: Partial<{ accepted: number; rejected: number; rework: number; scrap: number; disposition: string | null }>) =>
      branch.resolveProductionSplit({ accepted: 0, rejected: 0, rework: 0, scrap: 0, disposition: null, ...o } as never);
    assert.deepEqual(q({ accepted: 5 }), { ok: true, split: { release: 5, useAsIs: 0, rework: 0, scrap: 0 } });
    assert.deepEqual(q({ accepted: 3, rejected: 2, disposition: "REWORK" }), { ok: true, split: { release: 3, useAsIs: 0, rework: 2, scrap: 0 } });
    assert.deepEqual(q({ rejected: 2, rework: 1, scrap: 1 }), { ok: true, split: { release: 0, useAsIs: 0, rework: 1, scrap: 1 } });
    assert.deepEqual(q({ rejected: 3, rework: 1, disposition: "USE_AS_IS" }), { ok: true, split: { release: 0, useAsIs: 2, rework: 1, scrap: 0 } });
    assert.equal(q({ rejected: 2 }).ok, false);
    assert.equal(q({ rejected: 2, disposition: "RETURN_TO_VENDOR" }).ok, false);
    assert.equal(q({ rejected: 2, rework: 3 }).ok, false);
    assert.equal(branch.dispositionReason({ number: "QC-1", remarks: "Burr\nDisposition: Re-deburr" }), "Re-deburr");
    assert.equal(branch.dispositionReason({ number: "QC-1", remarks: null }), "Rejected at final inspection QC-1");
  });

  it("keeps the completion form's e2e labels", () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), "src/components/ProductionCompletionForm.tsx"), "utf8");
    for (const label of [
      'label="Good produced qty"', 'label="Rejected qty (no stock-in)"', "aria-label={`Warehouse for ${material.item.code}`}",
      "aria-label={`Actual consumed for ${material.item.code}`}", "aria-label={`Consumption variance reason for ${material.item.code}`}",
      '"Complete and post stock"', 'label="Rework qty"', 'label="Rework reason *"', ">Create rework<",
    ]) assert.ok(src.includes(label), `${label} is still in the form`);
  });
});

describe("review: guards, locks and seed", () => {
  it("keeps a scrap decision pending while the write-off accounts cannot post, then posts it", async () => {
    await resetFlags();
    await flags({ enforceQcGate: true });
    const f = await family("SACC", { qcRequired: true, standardCost: 100 });
    const id = await newBatch(f, 3);
    ok(await complete(id, await body(id, { good: 3 })));
    const qc = await finalQc(id);
    await prisma.account.upsert({ where: { code: "5060" }, update: {}, create: { code: "5060", name: "Inventory Adjustment", type: "EXPENSE" } });
    const journalsBefore = await prisma.journalEntry.count();
    await prisma.account.update({ where: { code: "1300" }, data: { isActive: false } });
    try {
      const res = ok(await decide(qc.id, { result: "FAIL", rejectedQty: 3, rejectDisposition: "SCRAP", remarks: "Cracked web" }), "the decision is kept");
      assert.equal(res.disposition, "PENDING");
      const kept = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: qc.id } });
      assert.deepEqual([kept.result, kept.rejectDisposition, kept.dispositionPostedAt], ["FAIL", "SCRAP", null]);
      assert.match(ok(await qcStatus(id)).qualityChecks[0].pendingReason, /Account 1300 is inactive/);
      await prisma.account.update({ where: { code: "1300" }, data: { isActive: true } });
      await prisma.account.update({ where: { code: "5060" }, data: { isGroup: true } });
      const retry = rejected(await dispose(qc.id, {}), 409, /Account 5060 is a group/);
      assert.equal(retry.code, "DISPOSITION_PENDING");
    } finally {
      await prisma.account.update({ where: { code: "1300" }, data: { isActive: true } });
      await prisma.account.update({ where: { code: "5060" }, data: { isGroup: false } });
    }
    assert.equal(await onHand(f.fg.id, wh.qc), 3, "nothing moved while it waited");
    assert.equal((await ledger(id, "QC_SCRAP_OUT")).length, 0);
    assert.equal(await prisma.journalEntry.count(), journalsBefore);
    const posted = ok(await dispose(qc.id, {}));
    assert.equal(posted.disposition, "POSTED");
    assert.deepEqual((await ledger(id, "QC_SCRAP_OUT")).map((r) => [r.warehouseId, n(r.qtyOut)]), [[wh.qc, 3]]);
    const je = await prisma.journalEntry.findFirstOrThrow({ orderBy: { id: "desc" }, include: { lines: { include: { account: true } } } });
    assert.deepEqual(je.lines.map((l) => [l.account.code, n(l.debit), n(l.credit)]).sort(), [["1300", 0, 300], ["5060", 300, 0]]);
    assert.equal(n((await batchRow(id)).qtyScrap), 3);
  });

  it("scraps a zero-valued item without a write-off journal", async () => {
    await resetFlags();
    await flags({ enforceQcGate: true });
    const f = await family("ZERO", { qcRequired: true });
    const id = await newBatch(f, 2);
    ok(await complete(id, await body(id, { good: 2 })));
    const qc = await finalQc(id);
    const before = await prisma.journalEntry.count();
    const res = ok(await decide(qc.id, { result: "FAIL", rejectedQty: 2, rejectDisposition: "SCRAP", remarks: "Wrong drawing revision" }));
    assert.equal(res.disposition, "POSTED");
    assert.deepEqual((await ledger(id, "QC_SCRAP_OUT")).map((r) => n(r.qtyOut)), [2]);
    assert.equal(await prisma.journalEntry.count(), before, "nothing to write off");
    assert.equal(await onHand(f.fg.id, wh.qc), 0);
  });

  it("refuses completion into locked books; a disposition waits for the books to open and can be re-split meanwhile", async () => {
    await resetFlags();
    const f = await family("LOCK", { qcRequired: true, standardCost: 50 });
    const id = await newBatch(f, 4);
    await flags({ booksLockedUntil: DAY });
    rejected(await complete(id, await body(id, { good: 4 })), 409, /Books are locked up to/);
    const planned = await batchRow(id);
    assert.equal(planned.status, "PLANNED");
    assert.equal(await prisma.stockLedger.count({ where: { refNo: planned.number } }), 0, "a refused completion posts nothing");
    await flags({ booksLockedUntil: null, enforceQcGate: true });
    ok(await complete(id, await body(id, { good: 4 })));
    const qc = await finalQc(id);
    await flags({ booksLockedUntil: DAY });
    const failed = ok(await decide(qc.id, { result: "FAIL", acceptedQty: 2, rejectedQty: 2, remarks: "Burrs in the cross holes" }));
    assert.equal(failed.disposition, "PENDING");
    const waiting = rejected(await dispose(qc.id, { reworkQty: 2, reason: "Re-deburr the cross holes" }), 409, /Books are locked up to/);
    assert.equal(waiting.code, "DISPOSITION_PENDING");
    assert.deepEqual([waiting.recorded.reworkQty, waiting.recorded.scrapQty], [2, 0]);
    assert.equal(await onHand(f.fg.id, wh.qc), 4, "nothing moves into locked books");
    assert.equal(await prisma.productionBatch.count({ where: { reworkOfBatchId: id } }), 0);
    await flags({ booksLockedUntil: null });
    const posted = ok(await dispose(qc.id, { reworkQty: 1, scrapQty: 1, reason: "One piece is beyond repair" }));
    assert.deepEqual([posted.disposition, posted.reworkQty, posted.scrapQty], ["POSTED", 1, 1]);
    assert.deepEqual((await ledger(id, "QC_REWORK_OUT")).map((r) => n(r.qtyOut)), [1]);
    assert.deepEqual((await ledger(id, "QC_SCRAP_OUT")).map((r) => n(r.qtyOut)), [1]);
    assert.equal(await onHand(f.fg.id, wh.fg), 2);
    assert.equal(await onHand(f.fg.id, wh.qc), 0);
    assert.equal(n((await prisma.productionBatch.findFirstOrThrow({ where: { reworkOfBatchId: id } })).qtyPlanned), 1);
    await resetFlags();
  });

  it("refuses a disposition for an undecided, a legacy or a missing check", async () => {
    await resetFlags();
    await flags({ enforceQcGate: true });
    const f = await family("DGRD", { qcRequired: true });
    const id = await newBatch(f, 2);
    ok(await complete(id, await body(id, { good: 2 })));
    const qc = await finalQc(id);
    rejected(await dispose(qc.id, { reworkQty: 1, reason: "Too early" }), 409, /is not decided yet/);
    const legacy = await prisma.qualityCheck.create({ data: { number: "QC-FQ-LEGACY", date: DAY, refType: "PRODUCTION", refNo: (await batchRow(id)).number, result: "FAIL" } as never });
    rejected(await dispose(legacy.id, { reworkQty: 1, reason: "Legacy check" }), 409, /is not a gate inspection/);
    rejected(await dispose(999_999, {}), 404, /not found/);
    ok(await decide(qc.id, { result: "PASS" }));
    rejected(await dispose(qc.id, { reworkQty: 1, reason: "Nothing rejected" }), 409, /already posted/);
    assert.equal(await onHand(f.fg.id, wh.fg), 2);
  });

  it("measures a sub-assembly batch on a work order against its own plan", async () => {
    await resetFlags();
    const top = await family("SUBT");
    const sub = await family("SUBS");
    const jc = await jobcard({ itemId: top.fg.id, bomId: top.bom.id, qty: 2 });
    const id = await newBatch(sub, 5, jc.id);
    const cap = ok(await completionInfo(id)).cap;
    assert.deepEqual([cap.basis, cap.cap, cap.maxGood], ["BATCH", 5.5, 5.5]);
    rejected(await complete(id, await body(id, { good: 6, extra: { outputReason: "Extra bracket" } })), 422, /is planned for 5; 6 good is above the cap of 5\.5/);
    ok(await complete(id, await body(id, { good: 5 })), "not capped at the work order's 2 pieces");
  });

  it("scopes completion info and QC status to the operator's work orders; only production writers post on view", async () => {
    await resetFlags();
    await flags({ enforceQcGate: true });
    const f = await family("SCOPE", { qcRequired: true });
    const solo = await newBatch(f, 2);
    rejected(await completionInfo(solo, users.operator), 403, /not linked to a project assigned to you/);
    rejected(await qcStatus(solo, users.operator), 403);
    const jc = await jobcard({ itemId: f.fg.id, bomId: f.bom.id, qty: 4 });
    await prisma.jobcard.update({ where: { id: jc.id }, data: { assignedOperatorId: users.operator.id } });
    const id = await newBatch(f, 4, jc.id);
    ok(await complete(id, await body(id, { good: 4 })));
    const qc = await finalQc(id);
    const move = (dir: "out" | "in") => stock.postMovement({
      itemId: f.fg.id, warehouseId: wh.qc, date: DAY, refType: dir === "out" ? "TRANSFER_OUT" : "TRANSFER_IN", refNo: "TEST",
      ...(dir === "out" ? { qtyOut: 4 } : { qtyIn: 4 }),
    });
    await move("out");
    assert.equal(ok(await decide(qc.id, { result: "PASS" })).disposition, "PENDING");
    await move("in");
    const seen = ok(await qcStatus(id, users.operator));
    assert.deepEqual([seen.settled, seen.dispositionPending, seen.qualityChecks[0].pendingReason], [[], true, "Waiting to be posted"]);
    assert.equal(await onHand(f.fg.id, wh.qc), 4, "a read-only viewer posts nothing");
    const posted = ok(await qcStatus(id, users.staff));
    assert.deepEqual(posted.settled.map((s: Json) => [s.qcId, s.outcome]), [[qc.id, "POSTED"]]);
    assert.equal(await onHand(f.fg.id, wh.fg), 4);
  });

  it("seeds a held batch on date-only ledger rows that chain after the latest stock row", async () => {
    await resetFlags();
    const { seedR3Production } = await import("../prisma/seeds/round3/production");
    const bar = await item("RB-50-EN8", { type: "RAW_MATERIAL" });
    await opening(bar.id, wh.rm, 20);
    const ctx = {
      prisma, YY: today.slice(2, 4), D: (iso: string) => new Date(`${iso}T00:00:00.000Z`),
      daysAgo: (k: number) => new Date(DAY.getTime() - k * 86_400_000), users: {}, partyIds: {}, itemIds: {}, whIds: {}, deptIds: {},
    };
    await seedR3Production(ctx);
    const fg = await prisma.item.findUniqueOrThrow({ where: { code: "FG-QC-DEMO" } });
    assert.deepEqual([fg.qcRequired, fg.lotTracked, fg.serialTracked], [true, false, false]);
    const b = await prisma.productionBatch.findFirstOrThrow({ where: { itemId: fg.id } });
    assert.deepEqual([b.status, n(b.qtyProduced), n(b.qtyQcPending), n(b.qtyAccepted), b.finishedWarehouseId], ["COMPLETED", 10, 10, 0, wh.fg]);
    assert.equal(b.completedAt?.toISOString(), DAY.toISOString(), "on the latest stock row's own day, at UTC midnight");
    const rows = await prisma.stockLedger.findMany({ where: { refId: b.id, refNo: b.number }, orderBy: { id: "asc" } });
    assert.deepEqual(rows.map((r) => [r.refType, r.warehouseId, r.date.toISOString(), n(r.qtyIn), n(r.qtyOut), n(r.balance)]), [
      ["PRODUCTION_CONSUME", wh.rm, DAY.toISOString(), 0, 12, 8],
      ["PRODUCTION_IN", wh.qc, DAY.toISOString(), 10, 0, 10],
    ]);
    assert.equal(await stock.currentBalance(bar.id, wh.rm), 8);
    assert.equal(await stock.currentBalance(fg.id, wh.qc), 10);
    const qc = await prisma.qualityCheck.findFirstOrThrow({ where: { productionBatchId: b.id } });
    assert.deepEqual([qc.result, qc.stage, qc.autoCreated, n(qc.inspectedQty)], ["PENDING", "FINAL", true, 10]);
    await seedR3Production(ctx);
    assert.equal(await prisma.productionBatch.count({ where: { itemId: fg.id } }), 1, "idempotent");
    // The seeded check decides like any other final gate QC: a pass releases the held pieces.
    await flags({ enforceQcGate: true });
    assert.equal(ok(await decide(qc.id, { result: "PASS" })).disposition, "POSTED");
    assert.equal(await onHand(fg.id, wh.qc), 0);
    assert.equal(await onHand(fg.id, wh.fg), 10);
    await resetFlags();
  });
});
