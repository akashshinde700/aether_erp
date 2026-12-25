import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { NextRequest } from "next/server";
import type { PrismaClient } from "@prisma/client";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null>): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 0, body: null };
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
  assert.ok(result.body?.error, "error message expected");
  if (pattern) assert.match(String(result.body.error), pattern);
}

const D = (s: string) => new Date(`${s}T00:00:00.000Z`);
const date = "2026-12-20";

describe("quality UI round 3 (C3): GRN lines, revision freeze, lot sync and lot start status", () => {
  let db: TestDb;
  let prisma: PrismaClient;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let createDoc: any;
  let actions: typeof import("../src/server/api/actions");
  let qcGate: typeof import("../src/lib/qcGate");
  let lots: typeof import("../src/server/api/lots");
  let api: typeof import("../src/server/api/qualityTemplates");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let gateExt: any;
  const users: Record<string, SessionUser> = {};
  const ids: Record<string, number> = {};

  const grn = async (lines: { itemId: number; qty: number }[], user = users.admin) =>
    ok(await call(createDoc("grn", { date, partyId: ids.supplier, lines: lines.map((l) => ({ ...l, rate: 40 })) }, user)));
  const accept = async (id: number) => ok(await call(actions.runAction("grn", id, "accept", undefined, {}, users.admin)));
  const linesOf = (grnId: number) => prisma.grnLine.findMany({ where: { grnId }, orderBy: { id: "asc" } });
  const lotOf = (lotNo: string) => prisma.inventoryLot.findFirstOrThrow({ where: { lotNo } });
  const start = (body: Record<string, unknown>, user = users.admin) => call(api.startInspection(body, user));
  const okReadings = (paramId: number, n: number) => Array.from({ length: n }, (_, i) => ({ parameterId: paramId, sampleNo: i + 1, passFail: true }));
  const setGate = (on: boolean) => prisma.company.updateMany({ data: { enforceQcGate: on } });

  before(async () => {
    db = await setupPrismaTestDb();
    prisma = db.prisma;
    createDoc = (await import("../src/server/api/documents")).createDoc;
    actions = await import("../src/server/api/actions");
    qcGate = await import("../src/lib/qcGate");
    lots = await import("../src/server/api/lots");
    api = await import("../src/server/api/qualityTemplates");
    gateExt = (await import("../src/server/api/ext/qcGate")).qcGateExt;

    for (const [key, role] of [["admin", "ADMIN"], ["staff", "STAFF"], ["qc", "STAFF"], ["opqc", "OPERATOR"]] as const) {
      const row = await prisma.user.create({ data: { email: `qr3-${key}@test.example`, name: `QR3 ${key}`, role, passwordHash: "unused" } });
      users[key] = { id: row.id, email: row.email, name: row.name, role, departmentId: null };
    }
    for (const key of ["qc", "opqc"]) await prisma.userGrant.create({ data: { userId: users[key].id, grant: "QC_SIGNOFF", grantedById: users.admin.id } });
    for (const [code, name, type] of [["1300", "Stock", "ASSET"], ["2110", "GRN Clearing", "LIABILITY"], ["2100", "Creditors", "LIABILITY"]] as const) {
      await prisma.account.create({ data: { code, name, type } });
    }
    await prisma.company.create({ data: { name: "Quality R3 Test Works", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    for (const code of ["WH-RM", "WH-FG", "WH-MAIN"]) ids[code] = (await prisma.warehouse.create({ data: { code, name: code } })).id;
    const kg = await prisma.uom.create({ data: { code: "KG", name: "Kilogram" } });
    const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
    ids.rmA = (await prisma.item.create({ data: { code: "QR3-BAR-A", name: "Test bar A", type: "RAW_MATERIAL", uomId: kg.id, qcRequired: true, lotTracked: true } })).id;
    ids.rmB = (await prisma.item.create({ data: { code: "QR3-BAR-B", name: "Test bar B", type: "RAW_MATERIAL", uomId: kg.id, qcRequired: true, lotTracked: true } })).id;
    ids.fg = (await prisma.item.create({ data: { code: "QR3-FG", name: "Test housing", type: "FINISHED", uomId: nos.id, qcRequired: true, lotTracked: true } })).id;
    ids.supplier = (await prisma.party.create({ data: { code: "S-QR3", name: "Test Metals", type: "SUPPLIER", stateCode: 27 } })).id;

    const general = ok(await call(api.createTemplate({
      code: "qr3-gen", name: "General incoming", stage: "INCOMING", samplingMethod: "FIXED", sampleSize: 2,
      parameters: [{ name: "Surface", kind: "VISUAL", expectedText: "No cracks", isCritical: true }],
    }, users.admin)));
    ids.tGen = general.id;
    ids.pGen = ok(await call(api.getTemplate(general.id))).parameters[0].id;
    const forA = ok(await call(api.createTemplate({
      code: "qr3-bar-a", name: "Bar A incoming", stage: "INCOMING", itemId: ids.rmA, samplingMethod: "FIXED", sampleSize: 2,
      parameters: [{ name: "Marking", kind: "VISUAL", expectedText: "Heat number legible", isCritical: true }],
    }, users.admin)));
    ids.tA = forA.id;
    const final = ok(await call(api.createTemplate({
      code: "qr3-final", name: "Final", stage: "FINAL", samplingMethod: "FIXED", sampleSize: 1,
      parameters: [{ name: "Finish", kind: "VISUAL", expectedText: "Clean", isCritical: true }],
    }, users.admin)));
    ids.tFinal = final.id;
  });

  after(async () => {
    await db?.cleanup();
  });

  it("POST /quality/inspections records the GRN line, and needs it on a multi-line GRN unless the template is for one item", async () => {
    const g = await grn([{ itemId: ids.rmA, qty: 10 }, { itemId: ids.rmB, qty: 6 }, { itemId: ids.rmA, qty: 4 }]);
    const [l1, l2, l3] = await linesOf(g.id);
    const other = await grn([{ itemId: ids.rmB, qty: 2 }]);
    const [otherLine] = await linesOf(other.id);
    ids.grnMulti = g.id;
    [ids.l1, ids.l2, ids.l3] = [l1.id, l2.id, l3.id];

    rejected(await start({ grnId: g.id, templateId: ids.tGen }), 422, /pick the item/);
    rejected(await start({ grnId: g.id, templateId: ids.tGen, itemId: ids.rmA }), 422, /3 lines — pick the GRN line/);
    rejected(await start({ grnId: g.id, templateId: ids.tGen, grnLineId: otherLine.id }), 422, /is not a line of/);
    rejected(await start({ grnId: g.id, templateId: ids.tGen, grnLineId: l3.id, itemId: ids.rmB }), 422, /not the selected item/);
    rejected(await start({ grnId: g.id, templateId: ids.tGen, grnLineId: l3.id, inspectedQty: 5 }), 422, /more than the 4 received/);

    const byItem = ok(await start({ grnId: g.id, templateId: ids.tGen, itemId: ids.rmB }));
    assert.equal(byItem.grnLineId, l2.id, "the only line of the item is derived");
    const byLine = ok(await start({ grnId: g.id, templateId: ids.tGen, grnLineId: l3.id }));
    const row = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: byLine.id } });
    assert.equal(row.grnLineId, l3.id);
    assert.equal(Number(row.inspectedQty), 4, "the lot is the line's quantity");
    const view = await api.inspectionView(byLine.id, users.admin);
    assert.equal(view.item?.id, ids.rmA, "the item comes from the GRN line");
    assert.equal(view.gate.isGate, false);
    ids.qcL3 = byLine.id;

    const itemTemplate = ok(await start({ grnId: g.id, templateId: ids.tA }));
    assert.equal(itemTemplate.grnLineId, null, "an item template may cover every line of its item");
    assert.equal(Number((await prisma.qualityCheck.findUniqueOrThrow({ where: { id: itemTemplate.id } })).inspectedQty), 14);
  });

  it("a passed line-level check releases only that line's quarantined lots (lots flag off: lots start in quarantine)", async () => {
    await accept(ids.grnMulti);
    ok(await call(lots.receiveLots({ grnLineId: ids.l1, lots: [{ qty: 10, lotNo: "QR3-L1" }] }, users.admin)));
    ok(await call(lots.receiveLots({ grnLineId: ids.l3, lots: [{ qty: 4, lotNo: "QR3-L3" }] }, users.admin)));
    assert.equal((await lotOf("QR3-L1")).status, "QUARANTINE");
    assert.equal((await lotOf("QR3-L3")).status, "QUARANTINE");
    const out = ok(await call(api.evaluateInspection(ids.qcL3, { measurements: okReadings(ids.pGen, 2) }, users.admin)));
    assert.equal(out.result, "PASS");
    assert.deepEqual(out.lotsReleased, ["QR3-L3"]);
    assert.equal((await lotOf("QR3-L3")).status, "RELEASED");
    assert.equal((await lotOf("QR3-L3")).qualityCheckId, ids.qcL3);
    assert.equal((await lotOf("QR3-L1")).status, "QUARANTINE", "line 1 was not inspected by it");
    const audit = await prisma.auditLog.findFirst({ where: { entity: "QualityCheck", entityId: ids.qcL3, action: "LOTS_SETTLED" } });
    assert.ok(audit, "the lot sync is audited on the check");
  });

  it("a FAIL that accepted nothing rejects the quarantined lots; partial results and users without lots write leave them", async () => {
    // partial: 6 accepted, 4 rejected — lots stay in quarantine
    const partial = ok(await start({ grnId: ids.grnMulti, templateId: ids.tGen, grnLineId: ids.l1 }));
    const failing = [{ parameterId: ids.pGen, sampleNo: 1, passFail: false }, { parameterId: ids.pGen, sampleNo: 2, passFail: true }];
    const p = ok(await call(api.evaluateInspection(partial.id, { measurements: failing, acceptedQty: 6, rejectedQty: 4 }, users.admin)));
    assert.equal(p.result, "FAIL");
    assert.deepEqual(p.lotsRejected, []);
    assert.equal((await lotOf("QR3-L1")).status, "QUARANTINE");
    // no lots write (an operator holding QC sign-off): nothing is rejected
    const g2 = await grn([{ itemId: ids.rmB, qty: 5 }]);
    await accept(g2.id);
    const [line] = await linesOf(g2.id);
    ok(await call(lots.receiveLots({ grnLineId: line.id, lots: [{ qty: 5, lotNo: "QR3-B5" }] }, users.admin)));
    const byOp = ok(await start({ grnId: g2.id, templateId: ids.tGen }));
    await prisma.qualityCheck.update({ where: { id: byOp.id }, data: { result: "FAIL", acceptedQty: 0, rejectedQty: 5 } });
    const o = await prisma.$transaction((tx) => lots.settleLotsForQualityCheck(tx, byOp.id, users.opqc));
    assert.deepEqual(o, { released: [], rejected: [] }, "an operator (lots read) does not reject lots");
    assert.equal((await lotOf("QR3-B5")).status, "QUARANTINE");
    // full rejection by a user who may change lots
    const full = ok(await start({ grnId: g2.id, templateId: ids.tGen }));
    const f = ok(await call(api.evaluateInspection(full.id, { measurements: failing }, users.staff)));
    assert.equal(f.acceptedQty, 0);
    assert.deepEqual(f.lotsRejected, ["QR3-B5"]);
    const lot = await lotOf("QR3-B5");
    assert.equal(lot.status, "REJECTED");
    assert.equal(lot.qualityCheckId, full.id);
    assert.match(lot.holdReason ?? "", /failed/);
    // a lot rejected with the check cannot come back on the same check
    rejected(await call(lots.lotAction(lot.id, "release", { qualityCheckId: full.id }, users.admin)), 422);
  });

  it("freezes the template revision at the first reading: later revisions do not change the inspection", async () => {
    const t = ok(await call(api.createTemplate({
      code: "qr3-frz", name: "Freeze", stage: "INCOMING", itemId: ids.rmB, samplingMethod: "FIXED", sampleSize: 2,
      parameters: [
        { name: "OD", kind: "NUMERIC", unit: "mm", nominal: 10, minValue: 9, maxValue: 11, isCritical: true },
        { name: "Chamfer", kind: "PASS_FAIL", isRequired: false },
      ],
    }, users.admin)));
    const [od, chamfer] = ok(await call(api.getTemplate(t.id))).parameters;
    const g = await grn([{ itemId: ids.rmB, qty: 8 }]);
    const qc = ok(await start({ grnId: g.id, templateId: t.id }));
    assert.equal((await prisma.qualityCheck.findUniqueOrThrow({ where: { id: qc.id } })).templateRevision, null, "nothing is frozen before a reading");
    ok(await call(api.saveMeasurements(qc.id, { measurements: [{ parameterId: od.id, sampleNo: 1, value: 10 }] }, users.admin)));
    const frozen = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: qc.id } });
    assert.equal(frozen.templateRevision, 1);
    assert.deepEqual(JSON.parse(frozen.templateSnapshot ?? "{}").parameters.map((x: Json) => x.id), [od.id, chamfer.id]);

    const current = ok(await call(api.getTemplate(t.id)));
    ok(await call(api.updateTemplate(t.id, { ...current, revision: 1, parameters: current.parameters.map((x: Json) => (x.id === od.id ? { ...x, nominal: 0.5, minValue: 0, maxValue: 1 } : x)) }, users.admin)));
    const r2 = ok(await call(api.getTemplate(t.id)));
    assert.equal(r2.revision, 2);
    rejected(await call(api.updateTemplate(t.id, { ...r2, revision: 2, parameters: r2.parameters.filter((x: Json) => x.id !== chamfer.id) }, users.admin)), 409, /frozen on a revision/);

    const view = await api.inspectionView(qc.id, users.admin);
    assert.equal(view.frozenRevision, 1);
    assert.equal(view.parameters.find((x) => x.id === od.id)?.maxValue, 11, "the pending inspection shows the frozen limits");
    const out = ok(await call(api.evaluateInspection(qc.id, { measurements: [{ parameterId: od.id, sampleNo: 1, value: 10 }, { parameterId: od.id, sampleNo: 2, value: 10.4 }] }, users.admin)));
    assert.equal(out.result, "PASS", "judged on r1 (9–11), not on r2 (0–1)");
    assert.equal(out.templateRevision, 1);
    const decided = await api.inspectionView(qc.id, users.admin);
    assert.equal(decided.frozenRevision, 1, "judged on the frozen revision");
    assert.equal(decided.decidedRevision, 2, "recorded while r2 was in force");
    assert.equal(decided.parameters.find((x) => x.id === od.id)?.minValue, 9);
    // decided: the parameter may go now, and a check decided without readings saved first freezes at the decision
    const r2b = ok(await call(api.getTemplate(t.id)));
    ok(await call(api.updateTemplate(t.id, { ...r2b, revision: 2, parameters: r2b.parameters.filter((x: Json) => x.id !== chamfer.id) }, users.admin)));
    const g2 = await grn([{ itemId: ids.rmB, qty: 3 }]);
    const direct = ok(await start({ grnId: g2.id, templateId: t.id }));
    const failed = ok(await call(api.evaluateInspection(direct.id, { measurements: [{ parameterId: od.id, sampleNo: 1, value: 10 }, { parameterId: od.id, sampleNo: 2, value: 10 }] }, users.admin)));
    assert.equal(failed.result, "FAIL", "r3 limits (0–1) apply to a check never frozen");
    assert.equal((await prisma.qualityCheck.findUniqueOrThrow({ where: { id: direct.id } })).templateRevision, 3);
  });

  it("applies a template to an auto-created gate check (line item, stage, quantity) and signs it off through /evaluate", async () => {
    await setGate(true);
    const g = await grn([{ itemId: ids.rmA, qty: 12 }, { itemId: ids.rmB, qty: 7 }]);
    const [lA, lB] = await linesOf(g.id);
    const gates = await prisma.qualityCheck.findMany({ where: { grnId: g.id }, orderBy: { id: "asc" } });
    assert.equal(gates.length, 2);
    const qcB = gates.find((q) => q.grnLineId === lB.id)!;
    rejected(await call(api.applyTemplate(qcB.id, { templateId: ids.tFinal }, users.admin)), 422, /final stage/);
    rejected(await call(api.applyTemplate(qcB.id, { templateId: ids.tGen, inspectedQty: 3 }, users.admin)), 422, /cannot change/);
    rejected(await call(api.applyTemplate(qcB.id, { templateId: ids.tGen, grnLineId: lA.id }, users.admin)), 422, /start a new inspection/);
    rejected(await call(api.applyTemplate(qcB.id, { templateId: ids.tA }, users.admin)), 422, /is for item/);
    const applied = ok(await call(api.applyTemplate(qcB.id, { templateId: ids.tGen }, users.admin)));
    assert.equal(applied.grnLineId, lB.id);
    const view = await api.inspectionView(qcB.id, users.admin);
    assert.equal(view.item?.id, ids.rmB);
    assert.equal(view.qc.inspectedQty, 7);
    assert.equal(view.gate.isGate, true);
    assert.equal(view.gate.stage, "INCOMING");
    assert.equal(view.gate.derived, "PENDING");

    const body = { measurements: okReadings(ids.pGen, 2) };
    rejected(await call(gateExt.post({} as NextRequest, ["quality", String(qcB.id), "evaluate"], body, users.staff)), 403, /QC sign-off/);
    ok(await call(gateExt.post({} as NextRequest, ["quality", String(qcB.id), "evaluate"], body, users.qc)));
    const after = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: qcB.id } });
    assert.equal(after.decidedById, users.qc.id);
    assert.ok(after.dispositionPostedAt, "a pass posts its disposition");
    assert.equal(after.templateRevision, 1, "the decision froze the revision");
    const decided = await api.inspectionView(qcB.id, users.admin);
    assert.equal(decided.gate.derived, "APPROVED");
    assert.equal(decided.gate.decidedBy, users.qc.name);
    ids.gateGrn = g.id;
    ids.gateLineB = lB.id;
    ids.gateLineA = lA.id;
    ids.gateQcA = gates.find((q) => q.grnLineId === lA.id)!.id;
  });

  it("new GRN lots start RELEASED once the line's gate check passed, and in quarantine while it is pending", async () => {
    // line A's gate check is still pending: the GRN cannot be accepted yet, so decide it as a partial result
    ok(await call(actions.runAction("quality", ids.gateQcA, "result", undefined, { result: "FAIL", acceptedQty: 9, rejectedQty: 3, remarks: "Pitting on 3" }, users.qc)));
    await accept(ids.gateGrn);
    ok(await call(lots.receiveLots({ grnLineId: ids.gateLineB, lots: [{ qty: 7, lotNo: "QR3-GB" }] }, users.admin)));
    const b = await lotOf("QR3-GB");
    assert.equal(b.status, "RELEASED", "line B passed its gate check");
    assert.equal(b.qualityCheckId, (await prisma.qualityCheck.findFirstOrThrow({ where: { grnLineId: ids.gateLineB } })).id);
    // line A: accepted 9 of 12 (rejects never enter stock) — its lots are within the accepted quantity
    ok(await call(lots.receiveLots({ grnLineId: ids.gateLineA, lots: [{ qty: 5, lotNo: "QR3-GA1" }, { qty: 4, lotNo: "QR3-GA2" }] }, users.admin)));
    assert.equal((await lotOf("QR3-GA1")).status, "RELEASED");
    assert.equal((await lotOf("QR3-GA2")).status, "RELEASED");
    const created = await prisma.auditLog.findFirst({ where: { entity: "InventoryLot", entityId: (await lotOf("QR3-GA1")).id, action: "CREATE" } });
    assert.match(created?.details ?? "", /qualityCheck/, "the gate check is audited with the lot");
    await setGate(false);
  });

  it("production output lots: PASS → RELEASED, FAIL → accepted part RELEASED and the rest REJECTED, straddling refused", async () => {
    const mk = async (number: string) => prisma.productionBatch.create({
      data: { number, date: D(date), itemId: ids.fg, qtyPlanned: 10, qtyProduced: 10, status: "COMPLETED", completedAt: D(date), finishedWarehouseId: ids["WH-FG"] },
    });
    const gateFor = (batch: { id: number; number: string }) => prisma.$transaction((tx) => qcGate.createGateCheck(tx, {
      stage: "FINAL", refType: "PRODUCTION", refNo: batch.number, productionBatchId: batch.id, inspectedQty: 10,
    }, users.admin));
    // pending gate check: quarantine (unchanged)
    const pendingBatch = await mk("PB-QR3-0");
    await gateFor(pendingBatch);
    ok(await call(lots.produceLots({ batchId: pendingBatch.id, output: { qty: 10, lotNo: "QR3-P0" } }, users.admin)));
    assert.equal((await lotOf("QR3-P0")).status, "QUARANTINE");
    // pass
    const passBatch = await mk("PB-QR3-1");
    const passQc = await gateFor(passBatch);
    await prisma.qualityCheck.update({ where: { id: passQc.id }, data: { result: "PASS", acceptedQty: 10, rejectedQty: 0, decidedAt: new Date(), decidedById: users.qc.id } });
    ok(await call(lots.produceLots({ batchId: passBatch.id, output: { qty: 10, lotNo: "QR3-P1" } }, users.admin)));
    assert.equal((await lotOf("QR3-P1")).status, "RELEASED");
    // fail: 6 accepted, 4 scrapped
    const failBatch = await mk("PB-QR3-2");
    const failQc = await gateFor(failBatch);
    await prisma.qualityCheck.update({ where: { id: failQc.id }, data: { result: "FAIL", acceptedQty: 6, rejectedQty: 4, rejectDisposition: "SCRAP", decidedAt: new Date(), decidedById: users.qc.id } });
    rejected(await call(lots.produceLots({ batchId: failBatch.id, output: { qty: 8, lotNo: "QR3-P2X" } }, users.admin)), 422, /runs past it/);
    ok(await call(lots.produceLots({ batchId: failBatch.id, output: { qty: 6, lotNo: "QR3-P2A" } }, users.admin)));
    ok(await call(lots.produceLots({ batchId: failBatch.id, output: { qty: 4, lotNo: "QR3-P2B" } }, users.admin)));
    assert.equal((await lotOf("QR3-P2A")).status, "RELEASED");
    const ng = await lotOf("QR3-P2B");
    assert.equal(ng.status, "REJECTED");
    assert.match(ng.holdReason ?? "", /Rejected by quality check .* \(scrap\)/);
    // a gate FAIL releases within what it accepted: the 4 rejected units cannot ride on it
    rejected(await call(lots.lotAction(ng.id, "release", { qualityCheckId: failQc.id }, users.admin)), 422);
  });

  /* ───────── independent review (C3) ───────── */

  it("review: GRN lots follow the check grn/accept went by — a passing re-inspection after a gate FAIL starts them RELEASED", async () => {
    await setGate(true);
    try {
      const g = await grn([{ itemId: ids.rmA, qty: 8 }]);
      const [line] = await linesOf(g.id);
      const gateQc = await prisma.qualityCheck.findFirstOrThrow({ where: { grnLineId: line.id, autoCreated: true } });
      ok(await call(actions.runAction("quality", gateQc.id, "result", undefined, { result: "FAIL", acceptedQty: 0, rejectedQty: 8, remarks: "Wrong grade marking" }, users.qc)));
      assert.equal((await prisma.qualityCheck.findUniqueOrThrow({ where: { id: gateQc.id } })).rejectDisposition, "RETURN_TO_VENDOR");
      // the supplier disputes it: a template re-inspection of the line passes everything (it decides the gated line)
      const re = ok(await start({ grnId: g.id, templateId: ids.tGen }));
      assert.equal(re.grnLineId, line.id);
      const passed = ok(await call(api.evaluateInspection(re.id, { measurements: okReadings(ids.pGen, 2) }, users.qc)));
      assert.equal(passed.result, "PASS");
      const status = await qcGate.qcStatusForGrnLine(line.id);
      assert.equal(status?.state, "PASS", "grn/accept goes by the newer re-inspection");
      assert.equal(status?.defaultAccepted, 8);
      await accept(g.id);
      assert.equal(Number((await prisma.grnLine.findUniqueOrThrow({ where: { id: line.id } })).qtyAccepted), 8);
      ok(await call(lots.receiveLots({ grnLineId: line.id, lots: [{ qty: 8, lotNo: "QR3-RE8" }] }, users.admin)));
      const lot = await lotOf("QR3-RE8");
      assert.equal(lot.status, "RELEASED", "the accepted goods are not born rejected by the superseded gate FAIL");
      assert.equal(lot.qualityCheckId, re.id);

      // a re-inspection raised after acceptance (still pending) keeps new lots in quarantine
      const g2 = await grn([{ itemId: ids.rmA, qty: 5 }]);
      const [line2] = await linesOf(g2.id);
      const gate2 = await prisma.qualityCheck.findFirstOrThrow({ where: { grnLineId: line2.id, autoCreated: true } });
      ok(await call(actions.runAction("quality", gate2.id, "result", undefined, { result: "PASS" }, users.qc)));
      await accept(g2.id);
      ok(await start({ grnId: g2.id, templateId: ids.tGen }));
      ok(await call(lots.receiveLots({ grnLineId: line2.id, lots: [{ qty: 5, lotNo: "QR3-RE5" }] }, users.admin)));
      assert.equal((await lotOf("QR3-RE5")).status, "QUARANTINE", "a pending re-inspection holds new lots");
    } finally {
      await setGate(false);
    }
  });

  it("review: a gate FAIL releases lots by what they hold now, so the rejected units can be adjusted out first", async () => {
    const batch = await prisma.productionBatch.create({
      data: { number: "PB-QR3-ADJ", date: D(date), itemId: ids.fg, qtyPlanned: 11, qtyProduced: 11, status: "COMPLETED", completedAt: D(date), finishedWarehouseId: ids["WH-FG"] },
    });
    const gateQc = await prisma.$transaction((tx) => qcGate.createGateCheck(tx, {
      stage: "FINAL", refType: "PRODUCTION", refNo: batch.number, productionBatchId: batch.id, inspectedQty: 11,
    }, users.admin));
    for (const [lotNo, qty] of [["QR3-ADJ-A", 4], ["QR3-ADJ-B", 4], ["QR3-ADJ-C", 2], ["QR3-ADJ-D", 1]] as const) {
      ok(await call(lots.produceLots({ batchId: batch.id, output: { qty, lotNo } }, users.admin)));
      assert.equal((await lotOf(lotNo)).status, "QUARANTINE", "output recorded before the decision waits in quarantine");
    }
    await prisma.qualityCheck.update({ where: { id: gateQc.id }, data: { result: "FAIL", acceptedQty: 6, rejectedQty: 5, rejectDisposition: "SCRAP", decidedAt: new Date(), decidedById: users.qc.id } });
    const [a, b, c, d] = await Promise.all(["QR3-ADJ-A", "QR3-ADJ-B", "QR3-ADJ-C", "QR3-ADJ-D"].map(lotOf));
    ok(await call(lots.lotAction(a.id, "release", { qualityCheckId: gateQc.id }, users.admin)));
    rejected(await call(lots.lotAction(b.id, "release", { qualityCheckId: gateQc.id }, users.admin)), 422, /accepted 6 NOS and 4 NOS is already released/);
    // rejected units are taken out of lots B and C first, then what is left in them fits what was accepted
    ok(await call(lots.lotAction(b.id, "adjust", { qty: -3, reason: "Rejected at final inspection" }, users.admin)));
    ok(await call(lots.lotAction(c.id, "adjust", { qty: -1, reason: "Rejected at final inspection" }, users.admin)));
    ok(await call(lots.lotAction(b.id, "release", { qualityCheckId: gateQc.id }, users.admin)));
    ok(await call(lots.lotAction(c.id, "release", { qualityCheckId: gateQc.id }, users.admin)));
    for (const lotNo of ["QR3-ADJ-A", "QR3-ADJ-B", "QR3-ADJ-C"]) assert.equal((await lotOf(lotNo)).status, "RELEASED");
    // 4 + 1 + 1 = the 6 accepted; a recount after release does not free room for lot D (1 of the 5 rejected)
    ok(await call(lots.lotAction(c.id, "adjust", { qty: 1, reason: "Recount found one more" }, users.admin)));
    rejected(await call(lots.lotAction(d.id, "release", { qualityCheckId: gateQc.id }, users.admin)), 422, /6 NOS is already released with it; lot QR3-ADJ-D \(1 NOS\) does not fit/);
    assert.equal((await lotOf("QR3-ADJ-D")).status, "QUARANTINE");
  });

  it("review: a template edit cannot retype a parameter a pending inspection is frozen on", async () => {
    const t = ok(await call(api.createTemplate({
      code: "qr3-frz2", name: "Freeze retype", stage: "INCOMING", itemId: ids.rmB, samplingMethod: "FIXED", sampleSize: 1,
      parameters: [
        { name: "Length", kind: "NUMERIC", unit: "mm", minValue: 99, maxValue: 101, isCritical: true },
        { name: "Burr", kind: "PASS_FAIL", isRequired: false },
      ],
    }, users.admin)));
    const [len, burr] = ok(await call(api.getTemplate(t.id))).parameters;
    const g = await grn([{ itemId: ids.rmB, qty: 2 }]);
    const qc = ok(await start({ grnId: g.id, templateId: t.id }));
    ok(await call(api.saveMeasurements(qc.id, { measurements: [{ parameterId: len.id, sampleNo: 1, value: 100 }] }, users.admin)));
    const current = ok(await call(api.getTemplate(t.id)));
    const retyped = current.parameters.map((x: Json) => (x.id === burr.id ? { ...x, kind: "NUMERIC", minValue: 0, maxValue: 0.2 } : x));
    rejected(await call(api.updateTemplate(t.id, { ...current, revision: current.revision, parameters: retyped }, users.admin)), 409, /frozen/);
    // once the inspection is decided the parameter may change type (it has no readings)
    ok(await call(api.evaluateInspection(qc.id, {}, users.admin)));
    ok(await call(api.updateTemplate(t.id, { ...current, revision: current.revision, parameters: retyped }, users.admin)));
  });
});
