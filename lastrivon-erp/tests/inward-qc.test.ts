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

describe("inward QC gate, GRN controls and GRN cancel (round 3 · B2)", () => {
  let db: TestDb;
  let prisma: PrismaClient;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let createDoc: any;
  let actions: typeof import("../src/server/api/actions");
  let qcGate: typeof import("../src/lib/qcGate");
  let lots: typeof import("../src/server/api/lots");
  let templates: typeof import("../src/server/api/qualityTemplates");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let inwardExt: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let gateExt: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let authorizeRoute: any;
  const users: Record<string, SessionUser> = {};
  const ids: Record<string, number> = {};

  const grn = (body: Record<string, unknown>, user = users.admin) => call(createDoc("grn", { date, partyId: ids.supplier, ...body }, user));
  const accept = (id: number, body: Record<string, unknown> = {}, user = users.admin) => call(actions.runAction("grn", id, "accept", undefined, body, user));
  const result = (id: number, body: Record<string, unknown>, user = users.admin) => call(actions.runAction("quality", id, "result", undefined, body, user));
  const extPost = (segments: (string | number)[], body: Record<string, unknown>, user: SessionUser) =>
    call(inwardExt.post({} as NextRequest, segments.map(String), body, user));
  const gatePost = (segments: (string | number)[], body: Record<string, unknown>, user: SessionUser) =>
    call(gateExt.post({} as NextRequest, segments.map(String), body, user));
  const setGate = (on: boolean) => prisma.company.updateMany({ data: { enforceQcGate: on } });
  const balance = async (itemId: number, warehouseId: number) => {
    const last = await prisma.stockLedger.findFirst({ where: { itemId, warehouseId }, orderBy: [{ date: "desc" }, { id: "desc" }] });
    return Number(last?.balance ?? 0);
  };
  const linesOf = (grnId: number) => prisma.grnLine.findMany({ where: { grnId }, orderBy: { id: "asc" } });
  const gateQcsOf = (grnId: number) => prisma.qualityCheck.findMany({ where: { grnId }, orderBy: { id: "asc" } });

  before(async () => {
    db = await setupPrismaTestDb();
    prisma = db.prisma;
    createDoc = (await import("../src/server/api/documents")).createDoc;
    actions = await import("../src/server/api/actions");
    qcGate = await import("../src/lib/qcGate");
    lots = await import("../src/server/api/lots");
    templates = await import("../src/server/api/qualityTemplates");
    inwardExt = (await import("../src/server/api/ext/inwardQc")).inwardQcExt;
    gateExt = (await import("../src/server/api/ext/qcGate")).qcGateExt;
    authorizeRoute = (await import("../src/server/api/rbac")).authorizeRoute;

    for (const [key, role] of [["admin", "ADMIN"], ["manager", "MANAGER"], ["staff", "STAFF"], ["qc", "STAFF"], ["op", "OPERATOR"], ["pe", "PROJECT_ENGINEER"]] as const) {
      const row = await prisma.user.create({ data: { email: `iqc-${key}@test.example`, name: `IQC ${key}`, role, passwordHash: "unused" } });
      users[key] = { id: row.id, email: row.email, name: row.name, role, departmentId: null };
    }
    await prisma.userGrant.create({ data: { userId: users.qc.id, grant: "QC_SIGNOFF", grantedById: users.admin.id } });
    for (const [code, name, type] of [["1300", "Stock", "ASSET"], ["2110", "GRN Clearing", "LIABILITY"], ["2100", "Creditors", "LIABILITY"]] as const) {
      await prisma.account.create({ data: { code, name, type } });
    }
    await prisma.company.create({ data: { name: "Inward QC Test Works", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    for (const code of ["WH-RM", "WH-FG", "WH-MAIN"]) ids[code] = (await prisma.warehouse.create({ data: { code, name: code } })).id;
    ids.wip = (await prisma.warehouse.create({ data: { code: "WH-SHOP", name: "Shop floor", kind: "WIP" } })).id;
    ids.bay = (await prisma.warehouse.create({ data: { code: "WH-BAY2", name: "Receiving bay 2" } })).id;
    const kg = await prisma.uom.create({ data: { code: "KG", name: "Kilogram" } });
    const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
    ids.rm = (await prisma.item.create({ data: { code: "RB-25-T", name: "Round bar 25 test", type: "RAW_MATERIAL", uomId: kg.id, qcRequired: true } })).id;
    ids.plain = (await prisma.item.create({ data: { code: "HW-NUT-T", name: "Hex nut test", type: "RAW_MATERIAL", uomId: nos.id } })).id;
    ids.fg = (await prisma.item.create({ data: { code: "FG-BOUGHT-T", name: "Bought-out coupling", type: "FINISHED", uomId: nos.id } })).id;
    ids.lotRm = (await prisma.item.create({ data: { code: "PL-12-T", name: "Plate 12 test", type: "RAW_MATERIAL", uomId: kg.id, qcRequired: true, lotTracked: true } })).id;
    ids.supplier = (await prisma.party.create({ data: { code: "S-IQC1", name: "Test Alloys", type: "SUPPLIER", stateCode: 27 } })).id;
    ids.customer = (await prisma.party.create({ data: { code: "C-IQC1", name: "Test Pumps", type: "CUSTOMER" } })).id;
    const po = await prisma.purchaseOrder.create({
      data: {
        number: "PO-IQC-1", date: D("2026-12-10"), partyId: ids.supplier, status: "APPROVED", receiptTolerancePct: 10,
        lines: { create: [{ itemId: ids.rm, description: "Round bar 25", qty: 100, rate: 50 }, { itemId: ids.fg, description: "Coupling", qty: 10, rate: 900 }, { itemId: ids.plain, description: "Hex nut", qty: 50, rate: 20 }] },
      },
      include: { lines: { orderBy: { id: "asc" } } },
    });
    ids.po = po.id;
    [ids.poRm, ids.poFg, ids.poPlain] = po.lines.map((l) => l.id);
  });

  after(async () => {
    await db?.cleanup();
  });

  it("declares routes: QC status and registers follow grn read, cancel grn write, start-inspection quality write", () => {
    const status = (method: string, segments: string[], key: string) => authorizeRoute(method, segments, users[key])?.status ?? 200;
    assert.equal(status("GET", ["grn", "1", "qc-status"], "staff"), 200);
    assert.equal(status("GET", ["grn", "pending-qc"], "pe"), 200);
    assert.equal(status("GET", ["grn", "rejections"], "manager"), 200);
    assert.equal(status("POST", ["grn", "1", "cancel"], "staff"), 200, "the handler limits cancel to Admin / Manager");
    assert.equal(status("POST", ["grn", "1", "cancel"], "pe"), 403);
    assert.equal(status("POST", ["quality", "1", "start-inspection"], "op"), 200);
    assert.equal(status("GET", ["grn", "1", "nope"], "admin"), 404);
  });

  it("refuses a duplicate supplier document per supplier until the first GRN is rejected", async () => {
    const first = ok(await grn({ supplierDocNo: "inv-77", supplierDocDate: "2026-12-18", lines: [{ itemId: ids.plain, qty: 5, rate: 20 }] }));
    rejected(await grn({ supplierDocNo: " INV-77 ", lines: [{ itemId: ids.plain, qty: 1, rate: 20 }] }), 409, /Supplier document INV-77 is already on GRN GRN-/);
    rejected(await grn({ supplierDocNo: "INV-78", supplierDocDate: "2026-12-21", lines: [{ itemId: ids.plain, qty: 1 }] }), 422, /cannot be after the receipt date/);
    const head = await prisma.gRN.findUniqueOrThrow({ where: { id: first.id } });
    assert.equal(head.activeSupplierDocKey, `${ids.supplier}|INV-77`);
    ok(await call(actions.runAction("grn", first.id, "reject", undefined, { reason: "Wrong supplier challan" }, users.admin)));
    assert.equal((await prisma.gRN.findUniqueOrThrow({ where: { id: first.id } })).activeSupplierDocKey, null, "reject clears the key");
    ok(await grn({ supplierDocNo: "INV-77", lines: [{ itemId: ids.plain, qty: 2, rate: 20 }] }));
  });

  it("validates line stores, batch dates and finished goods on GRN create", async () => {
    rejected(await grn({ lines: [{ itemId: ids.plain, qty: 1, warehouseId: ids.wip }] }), 422, /cannot be received into WH-SHOP/);
    rejected(await grn({ lines: [{ itemId: ids.plain, qty: 1, mfgDate: "2026-12-22" }] }), 422, /mfg date/);
    rejected(await grn({ lines: [{ itemId: ids.plain, qty: 1, mfgDate: "2026-10-01", expiryDate: "2026-09-01" }] }), 422, /after the mfg date/);
    rejected(await grn({ lines: [{ itemId: ids.fg, qty: 1 }] }), 422, /finished good .* purchase order/);
    const bay = ok(await grn({ lines: [{ itemId: ids.plain, qty: 3, rate: 20, warehouseId: ids.bay, batchNo: "HT-1", mfgDate: "2026-11-01", expiryDate: "2027-11-01" }] }));
    const [line] = await linesOf(bay.id);
    assert.equal(line.warehouseId, ids.bay);
    assert.equal(line.batchNo, "HT-1");
    ok(await accept(bay.id));
    assert.equal(await balance(ids.plain, ids.bay), 3, "stock goes to the line's store");
  });

  it("applies the PO receipt tolerance on create and on both accept paths", async () => {
    rejected(await grn({ poId: ids.po, lines: [{ itemId: ids.rm, poLineId: ids.poRm, qty: 111 }] }), 422, /\+10% receipt tolerance = 110/);
    const within = ok(await grn({ poId: ids.po, lines: [{ itemId: ids.rm, poLineId: ids.poRm, qty: 110 }] }));
    ok(await accept(within.id));
    assert.equal(Number((await prisma.purchaseOrderLine.findUniqueOrThrow({ where: { id: ids.poRm } })).qtyReceived), 110);
    // a linked line above the cap (legacy row written directly) is refused at accept
    const over = await prisma.gRN.create({ data: { number: "GRN-IQC-OVER", date: D(date), partyId: ids.supplier, poId: ids.po, lines: { create: [{ itemId: ids.rm, poLineId: ids.poRm, qty: 1, rate: 50 }] } } });
    rejected(await accept(over.id), 422, /remaining quantity 0/);
    // unlinked legacy rows are distributed against the tolerance cap (50 + 10% = 55)
    await prisma.gRN.update({ where: { id: over.id }, data: { status: "REJECTED" } });
    const legacyOk = await prisma.gRN.create({ data: { number: "GRN-IQC-L1", date: D(date), partyId: ids.supplier, poId: ids.po, lines: { create: [{ itemId: ids.plain, qty: 55, rate: 20 }] } } });
    ok(await accept(legacyOk.id));
    assert.equal(Number((await prisma.purchaseOrderLine.findUniqueOrThrow({ where: { id: ids.poPlain } })).qtyReceived), 55);
    const legacyOver = await prisma.gRN.create({ data: { number: "GRN-IQC-L2", date: D(date), partyId: ids.supplier, poId: ids.po, lines: { create: [{ itemId: ids.plain, qty: 1, rate: 20 }] } } });
    rejected(await accept(legacyOver.id), 422, /cannot be fully allocated/);
    await prisma.gRN.update({ where: { id: legacyOver.id }, data: { status: "REJECTED" } });
  });

  it("receives bought-out finished goods on a PO line into the FG store", async () => {
    const fg = ok(await grn({ poId: ids.po, lines: [{ itemId: ids.fg, poLineId: ids.poFg, qty: 4 }] }));
    ok(await accept(fg.id));
    assert.equal(await balance(ids.fg, ids["WH-FG"]), 4);
    assert.equal((await linesOf(fg.id))[0].warehouseId, ids["WH-FG"]);
  });

  it("with the gate off nothing changes: no QC is raised and acceptance needs none", async () => {
    const plainGrn = ok(await grn({ lines: [{ itemId: ids.rm, qty: 6, rate: 50 }] }));
    assert.deepEqual(plainGrn.qualityChecks, []);
    assert.equal((await gateQcsOf(plainGrn.id)).length, 0);
    ok(await accept(plainGrn.id, { accepted: {} }));
    assert.equal(Number((await linesOf(plainGrn.id))[0].qtyAccepted), 6);
  });

  it("raises an INCOMING QC per qcRequired line on create and holds acceptance until it is decided", async () => {
    await setGate(true);
    const created = ok(await grn({ lines: [{ itemId: ids.rm, qty: 20, rate: 50 }, { itemId: ids.plain, qty: 5, rate: 20 }] }));
    ids.gateGrn = created.id;
    assert.equal(created.qualityChecks.length, 1);
    const [qc] = await gateQcsOf(created.id);
    const [rmLine] = await linesOf(created.id);
    assert.equal(qc.result, "PENDING");
    assert.equal(qc.autoCreated, true);
    assert.equal(qc.stage, "INCOMING");
    assert.equal(qc.refType, "GRN");
    assert.equal(qc.grnLineId, rmLine.id);
    assert.equal(Number(qc.inspectedQty), 20);
    ids.gateQc = qc.id;
    rejected(await accept(created.id), 409, /Line 1 \(RB-25-T\) is waiting for inward QC \(QC-/);

    const status = ok(await call(inwardExt.get({ nextUrl: new URL("http://localhost/api/grn/x/qc-status") } as unknown as NextRequest, ["grn", String(created.id), "qc-status"], users.staff)));
    assert.equal(status.ready, false);
    assert.deepEqual(status.lines.map((l: Json) => l.state), ["PENDING", "NOT_REQUIRED"]);

    rejected(await extPost(["quality", qc.id, "start-inspection"], {}, users.op), 403);
    ok(await extPost(["quality", qc.id, "start-inspection"], {}, users.staff));
    rejected(await accept(created.id), 409, /under inspection/);
  });

  it("creates missing gate QCs lazily in a committed transaction and answers 409 QC_PENDING", async () => {
    const legacy = await prisma.gRN.create({ data: { number: "GRN-IQC-LAZY", date: D(date), partyId: ids.supplier, lines: { create: [{ itemId: ids.rm, qty: 8, rate: 50 }] } } });
    const first = await accept(legacy.id);
    assert.equal(first.status, 409);
    assert.equal(first.body.code, "QC_PENDING");
    assert.equal(first.body.qualityCheckIds.length, 1);
    const qcs = await gateQcsOf(legacy.id);
    assert.equal(qcs.length, 1, "the QC survives the 409");
    assert.equal(qcs[0].id, first.body.qualityCheckIds[0]);
    rejected(await accept(legacy.id), 409, /waiting for inward QC/);
    assert.equal((await gateQcsOf(legacy.id)).length, 1, "no duplicate QC on retry");
    assert.equal((await prisma.gRN.findUniqueOrThrow({ where: { id: legacy.id } })).status, "PENDING");
  });

  it("requires the QC sign-off grant, checks quantities and posts the GRN disposition once", async () => {
    rejected(await result(ids.gateQc, { result: "FAIL", acceptedQty: 15, rejectedQty: 5 }, users.staff), 403, /QC sign-off/);
    rejected(await result(ids.gateQc, { result: "FAIL", acceptedQty: 15, rejectedQty: 4 }, users.qc), 422, /must equal the inspected quantity 20/);
    rejected(await result(ids.gateQc, { result: "FAIL", acceptedQty: 20, rejectedQty: 0 }, users.qc), 422, /rejected quantity/);
    const decided = ok(await result(ids.gateQc, { result: "FAIL", acceptedQty: 15, rejectedQty: 5, remarks: "Pitting on 5 bars" }, users.qc));
    assert.equal(decided.rejectDisposition, "RETURN_TO_VENDOR");
    assert.equal(decided.disposition, "POSTED");
    const qc = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: ids.gateQc } });
    assert.equal(qc.decidedById, users.qc.id);
    assert.ok(qc.decidedAt && qc.dispositionPostedAt);
    assert.equal(Number(qc.acceptedQty), 15);
    const [rmLine] = await linesOf(ids.gateGrn);
    assert.equal(rmLine.rejectReason, "Pitting on 5 bars", "the GRN branch records the rejection reason");

    const again = await prisma.$transaction((tx) => qcGate.postQcDisposition(tx, ids.gateQc, users.qc));
    assert.equal(again.status, "ALREADY_POSTED");
    const trail = await prisma.auditLog.findMany({ where: { entity: "QualityCheck", entityId: ids.gateQc, action: { startsWith: "DISPOSITION" } } });
    assert.equal(trail.length, 1, "the disposition posts exactly once");
  });

  it("keeps the sign-off independent of the operator who did the work", async () => {
    const jc = await prisma.jobcard.create({
      data: { number: "JC-IQC-1", date: D(date), partyId: ids.customer, itemDescription: "Coupling", qtyOrdered: 10, status: "IN_PROGRESS" },
    });
    const op = await prisma.jobcardOperation.create({ data: { jobcardId: jc.id, processName: "Turning", startedById: users.qc.id } });
    await assert.rejects(qcGate.assertCanSignOff({ id: 0, operationId: op.id }, users.qc), /The operator who did the work cannot sign off its QC/);
    await qcGate.assertCanSignOff({ id: 0, operationId: op.id }, users.manager);
    await assert.rejects(qcGate.assertCanSignOff({ id: 0, operationId: null }, users.op), /QC sign-off/);
  });

  it("defaults the accepted quantity to the QC, caps it, and asks reasons only for explicit rejections", async () => {
    const [rmLine, plainLine] = await linesOf(ids.gateGrn);
    rejected(await accept(ids.gateGrn, { accepted: { [rmLine.id]: 16 } }), 422, /exceeds the QC-\S+ accepted quantity 15/);
    rejected(await accept(ids.gateGrn, { accepted: { [rmLine.id]: 14 } }), 422, /Give a rejection reason for RB-25-T/);
    const before = await balance(ids.rm, ids["WH-RM"]);
    ok(await accept(ids.gateGrn, { accepted: { [rmLine.id]: 14, [plainLine.id]: 5 }, rejectionReasons: { [rmLine.id]: "Bent bars" } }));
    const [rmAfter] = await linesOf(ids.gateGrn);
    assert.equal(Number(rmAfter.qtyAccepted), 14);
    assert.equal(Number(rmAfter.qtyRejected), 6);
    assert.equal(rmAfter.rejectReason, "Bent bars");
    assert.equal(await balance(ids.rm, ids["WH-RM"]), before + 14);

    // implicit: the QC decides, its remarks become the rejection reason
    const second = ok(await grn({ lines: [{ itemId: ids.rm, qty: 10, rate: 50 }] }));
    const [qc2] = await gateQcsOf(second.id);
    ok(await result(qc2.id, { result: "FAIL", acceptedQty: 7, rejectedQty: 3, remarks: "Undersize OD" }, users.manager));
    ok(await accept(second.id));
    const [line2] = await linesOf(second.id);
    assert.equal(Number(line2.qtyAccepted), 7);
    assert.equal(Number(line2.qtyRejected), 3);
    assert.equal(line2.rejectReason, "Undersize OD");
    const register = ok(await call(inwardExt.get({ nextUrl: new URL("http://localhost/api/grn/rejections") } as unknown as NextRequest, ["grn", "rejections"], users.staff)));
    assert.ok(register.rows.some((r: Json) => r.grnNo === (second as Json).number && r.rejected === 3 && r.disposition === "RETURN_TO_VENDOR"));
  });

  it("routes template gate QCs through qcGateExt (sign-off, round-2 evaluation, disposition) and passes everything else through", async () => {
    const tpl = ok(await call(templates.createTemplate({
      code: "iqc-rb25", name: "RB-25 incoming", stage: "INCOMING", itemId: ids.rm, samplingMethod: "FIXED", sampleSize: 2,
      parameters: [{ name: "Surface", kind: "VISUAL", expectedText: "No cracks" }],
    }, users.admin)));
    const third = ok(await grn({ lines: [{ itemId: ids.rm, qty: 4, rate: 50 }] }));
    const [qc] = await gateQcsOf(third.id);
    ok(await call(templates.applyTemplate(qc.id, { templateId: tpl.id, itemId: ids.rm }, users.admin)));
    rejected(await gatePost(["quality", qc.id, "result"], { result: "FAIL", overrideReason: "Cracks on both samples" }, users.staff), 403, /QC sign-off/);
    const out = ok(await gatePost(["quality", qc.id, "result"], { result: "FAIL", overrideReason: "Cracks on both samples" }, users.qc));
    assert.equal(out.disposition, "POSTED");
    const after = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: qc.id } });
    assert.equal(after.result, "FAIL");
    assert.equal(after.rejectDisposition, "RETURN_TO_VENDOR");
    assert.equal(after.decidedById, users.qc.id);
    assert.ok(after.dispositionPostedAt);
    // legacy checks, decided checks and other routes fall through
    const legacy = await prisma.qualityCheck.create({ data: { number: "QC-IQC-LEG", date: D(date), refType: "GRN", refNo: "GRN-X", result: "PENDING" } });
    assert.equal((await gatePost(["quality", legacy.id, "result"], { result: "PASS" }, users.admin)).status, 0);
    assert.equal((await gatePost(["quality", qc.id, "evaluate"], {}, users.qc)).status, 0);
    assert.equal((await gatePost(["quality", "inspections"], {}, users.qc)).status, 0);
    ok(await accept(third.id));
    assert.equal((await prisma.gRN.findUniqueOrThrow({ where: { id: third.id } })).status, "REJECTED", "a fully rejected receipt ends REJECTED");
  });

  it("releases quarantined lots when a gate QC on the GRN passes", async () => {
    await setGate(false);
    const lotGrn = ok(await grn({ lines: [{ itemId: ids.lotRm, qty: 12, rate: 70 }] }));
    ok(await accept(lotGrn.id));
    const [line] = await linesOf(lotGrn.id);
    ok(await call(lots.receiveLots({ grnLineId: line.id, lots: [{ qty: 12, lotNo: "PL-LOT-1" }] }, users.admin)));
    assert.equal((await prisma.inventoryLot.findFirstOrThrow({ where: { lotNo: "PL-LOT-1" } })).status, "QUARANTINE");
    const qc = await prisma.$transaction((tx) => qcGate.createGateCheck(tx, {
      stage: "INCOMING", refType: "GRN", refNo: lotGrn.number ?? "GRN", grnId: lotGrn.id, grnLineId: line.id, inspectedQty: 12,
    }, users.admin));
    const passed = ok(await result(qc.id, { result: "PASS" }, users.qc));
    assert.deepEqual(passed.lotsReleased, ["PL-LOT-1"]);
    assert.equal((await prisma.inventoryLot.findFirstOrThrow({ where: { lotNo: "PL-LOT-1" } })).status, "RELEASED");
    ids.lotGrn = lotGrn.id;
  });

  it("wrap-up: a legacy PASS releases the lots of its GRN, and a GRN QC carrying a jobcard id is not mis-scoped", async () => {
    const lotGrn = ok(await grn({ lines: [{ itemId: ids.lotRm, qty: 5, rate: 70 }] }));
    ok(await accept(lotGrn.id));
    const [line] = await linesOf(lotGrn.id);
    ok(await call(lots.receiveLots({ grnLineId: line.id, lots: [{ qty: 5, lotNo: "PL-LOT-2" }] }, users.admin)));
    const head = await prisma.gRN.findUniqueOrThrow({ where: { id: lotGrn.id } });
    const jc = await prisma.jobcard.findFirstOrThrow({ where: { number: "JC-IQC-1" } });
    const legacy = await prisma.qualityCheck.create({
      data: { number: "QC-IQC-WRAP", date: D(date), refType: "GRN", refNo: head.number, grnId: head.id, jobcardId: jc.id, result: "PENDING" },
    });
    const res = ok(await result(legacy.id, { result: "PASS" }, users.staff));
    assert.equal(res.result, "PASS");
    assert.deepEqual(res.lotsReleased, ["PL-LOT-2"]);
    assert.equal((await prisma.inventoryLot.findFirstOrThrow({ where: { lotNo: "PL-LOT-2" } })).status, "RELEASED");
  });

  it("cancels an accepted GRN by reversal: stock out, journal reversed, PO rolled back, key cleared", async () => {
    const po = await prisma.purchaseOrder.create({
      data: { number: "PO-IQC-2", date: D("2026-12-12"), partyId: ids.supplier, status: "APPROVED", lines: { create: [{ itemId: ids.plain, description: "Hex nut", qty: 10, rate: 100 }] } },
      include: { lines: true },
    });
    const g = ok(await grn({ poId: po.id, supplierDocNo: "DC-501", lines: [{ itemId: ids.plain, poLineId: po.lines[0].id, qty: 10 }] }));
    ok(await accept(g.id));
    assert.equal((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status, "RECEIVED");
    const stockBefore = await balance(ids.plain, ids["WH-RM"]);
    rejected(await extPost(["grn", g.id, "cancel"], { reason: "Booked twice" }, users.staff), 403, /Admin or Manager/);
    rejected(await extPost(["grn", g.id, "cancel"], { reason: "x" }, users.manager), 422, /reason/);
    const out = ok(await extPost(["grn", g.id, "cancel"], { reason: "Booked twice" }, users.manager));
    assert.ok(out.journal);
    const head = await prisma.gRN.findUniqueOrThrow({ where: { id: g.id } });
    assert.equal(head.status, "CANCELLED");
    assert.equal(head.activeSupplierDocKey, null);
    assert.equal(head.cancelledById, users.manager.id);
    assert.equal(await balance(ids.plain, ids["WH-RM"]), stockBefore - 10);
    const mirror = await prisma.stockLedger.findFirstOrThrow({ where: { refType: "GRN_CANCEL", refId: g.id } });
    assert.equal(Number(mirror.qtyOut), 10);
    const reversal = await prisma.journalEntry.findFirstOrThrow({ where: { number: out.journal }, include: { lines: { include: { account: true } } } });
    assert.ok(reversal.reversalOfId, "linked to the receipt journal");
    const dr = reversal.lines.find((l) => Number(l.debit) > 0);
    const cr = reversal.lines.find((l) => Number(l.credit) > 0);
    assert.equal(dr?.account.code, "2110");
    assert.equal(cr?.account.code, "1300");
    assert.equal(Number(dr?.debit), 1000);
    assert.equal(Number((await prisma.purchaseOrderLine.findUniqueOrThrow({ where: { id: po.lines[0].id } })).qtyReceived), 0);
    assert.equal((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status, "APPROVED");
    rejected(await extPost(["grn", g.id, "cancel"], { reason: "Again" }, users.manager), 409, /Only an accepted GRN/);
    ok(await grn({ supplierDocNo: "DC-501", lines: [{ itemId: ids.plain, qty: 1 }] }));
  });

  it("refuses the cancel when the stock was used, a draft vendor bill or lots refer to the GRN", async () => {
    const used = ok(await grn({ lines: [{ itemId: ids.plain, qty: 4, rate: 10, warehouseId: ids["WH-MAIN"] }] }));
    ok(await accept(used.id));
    const bal = await balance(ids.plain, ids["WH-MAIN"]);
    await prisma.stockLedger.create({ data: { itemId: ids.plain, warehouseId: ids["WH-MAIN"], date: D("2026-12-21"), refType: "ISSUE", refNo: "IS-T", qtyIn: 0, qtyOut: bal, balance: 0 } });
    rejected(await extPost(["grn", used.id, "cancel"], { reason: "Wrong store" }, users.admin), 409, /already used/);
    assert.equal((await prisma.gRN.findUniqueOrThrow({ where: { id: used.id } })).status, "ACCEPTED", "nothing changed");

    const billed = ok(await grn({ lines: [{ itemId: ids.plain, qty: 2, rate: 10 }] }));
    ok(await accept(billed.id));
    await prisma.vendorBill.create({ data: { number: "VB-IQC-1", date: D(date), partyId: ids.supplier, grnId: billed.id, status: "DRAFT" } });
    rejected(await extPost(["grn", billed.id, "cancel"], { reason: "Duplicate" }, users.admin), 409, /vendor bill VB-IQC-1 \(draft\)/);

    rejected(await extPost(["grn", ids.lotGrn, "cancel"], { reason: "Duplicate" }, users.admin), 409, /Lots were recorded/);
  });

  it("lists pending-QC lines with their state", async () => {
    await setGate(true);
    const pend = ok(await grn({ lines: [{ itemId: ids.rm, qty: 3, rate: 50 }] }));
    const reg = ok(await call(inwardExt.get({ nextUrl: new URL("http://localhost/api/grn/pending-qc") } as unknown as NextRequest, ["grn", "pending-qc"], users.staff)));
    assert.equal(reg.gateOn, true);
    const row = reg.rows.find((r: Json) => r.grnId === pend.id);
    assert.equal(row.state, "PENDING");
    assert.ok(row.qcNo);
  });

  it("review: a legacy check that decides a gated line of a pending GRN needs the QC sign-off (built-in and template routes)", async () => {
    // the gate is on (previous test); a manual QC raised against the GRN counts for its lines
    const g = ok(await grn({ lines: [{ itemId: ids.rm, qty: 6, rate: 50 }] }));
    const manual = ok(await call(createDoc("quality", { date, refType: "GRN", grnId: g.id }, users.staff)));
    assert.deepEqual(await qcGate.gatedGrnLinesDecidedBy(manual.id), [`${g.number} RB-25-T`]);
    rejected(await result(manual.id, { result: "PASS" }, users.staff), 403, /QC sign-off/);
    assert.equal((await prisma.qualityCheck.findUniqueOrThrow({ where: { id: manual.id } })).result, "PENDING", "nothing recorded");
    ok(await result(manual.id, { result: "PASS" }, users.qc));
    const trail = await prisma.auditLog.findFirstOrThrow({ where: { entity: "QualityCheck", entityId: manual.id, action: "RESULT" } });
    assert.match(String(trail.details), /"legacy":true/);
    ok(await accept(g.id));
    assert.equal(Number((await linesOf(g.id))[0].qtyAccepted), 6);

    // template route (qcGateExt runs before qualityTemplatesExt)
    const g2 = ok(await grn({ lines: [{ itemId: ids.rm, qty: 2, rate: 50 }] }));
    const manual2 = ok(await call(createDoc("quality", { date, refType: "GRN", grnId: g2.id }, users.staff)));
    const tpl = await prisma.qualityTemplate.findFirstOrThrow({ where: { name: "RB-25 incoming" } });
    ok(await call(templates.applyTemplate(manual2.id, { templateId: tpl.id, itemId: ids.rm }, users.admin)));
    rejected(await gatePost(["quality", manual2.id, "result"], { result: "PASS" }, users.staff), 403, /QC sign-off/);
    rejected(await gatePost(["quality", manual2.id, "evaluate"], {}, users.staff), 403, /QC sign-off/);
    assert.equal((await gatePost(["quality", manual2.id, "evaluate"], { preview: true }, users.staff)).status, 0, "previews stay open");
    assert.equal((await gatePost(["quality", manual2.id, "result"], { result: "PASS" }, users.qc)).status, 0, "signed off: the round-2 evaluation records it");

    // gate off: legacy checks record as before, with no sign-off
    await setGate(false);
    assert.deepEqual(await qcGate.gatedGrnLinesDecidedBy(manual2.id), []);
    assert.equal((await gatePost(["quality", manual2.id, "result"], { result: "PASS" }, users.staff)).status, 0);
    await setGate(true);
  });

  it("review: a within-tolerance receipt stays acceptable after an earlier GRN fills the PO", async () => {
    await setGate(false);
    const po = await prisma.purchaseOrder.create({
      data: { number: "PO-IQC-3", date: D("2026-12-12"), partyId: ids.supplier, status: "APPROVED", receiptTolerancePct: 10, lines: { create: [{ itemId: ids.plain, description: "Hex nut", qty: 10, rate: 20 }] } },
      include: { lines: true },
    });
    const poLineId = po.lines[0].id;
    const full = ok(await grn({ poId: po.id, lines: [{ itemId: ids.plain, poLineId, qty: 10 }] }));
    const over = ok(await grn({ poId: po.id, lines: [{ itemId: ids.plain, poLineId, qty: 1 }] }));
    rejected(await grn({ poId: po.id, lines: [{ itemId: ids.plain, poLineId, qty: 0.5 }] }), 422, /receipt tolerance = 11/);
    ok(await accept(full.id));
    assert.equal((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status, "RECEIVED");
    ok(await accept(over.id));
    assert.equal(Number((await prisma.purchaseOrderLine.findUniqueOrThrow({ where: { id: poLineId } })).qtyReceived), 11);
    rejected(await grn({ poId: po.id, lines: [{ itemId: ids.plain, poLineId, qty: 1 }] }), 422, /remaining 0/);
    // without a tolerance a received PO takes nothing more
    const strict = await prisma.purchaseOrder.create({
      data: { number: "PO-IQC-4", date: D("2026-12-12"), partyId: ids.supplier, status: "RECEIVED", lines: { create: [{ itemId: ids.plain, description: "Hex nut", qty: 5, qtyReceived: 5, rate: 20 }] } },
      include: { lines: true },
    });
    rejected(await grn({ poId: strict.id, lines: [{ itemId: ids.plain, poLineId: strict.lines[0].id, qty: 1 }] }), 409, /RECEIVED purchase order/);
  });

  it("review: a USE_AS_IS disposition goes into stock at acceptance and records no rejection", async () => {
    await setGate(true);
    const g = ok(await grn({ lines: [{ itemId: ids.rm, qty: 20, rate: 50 }] }));
    const [qc] = await gateQcsOf(g.id);
    const out = ok(await result(qc.id, { result: "FAIL", acceptedQty: 15, rejectedQty: 5, rejectDisposition: "USE_AS_IS", remarks: "Surface marks, usable under concession" }, users.qc));
    assert.equal(out.rejectDisposition, "USE_AS_IS");
    assert.equal(out.disposition, "POSTED");
    assert.equal((await linesOf(g.id))[0].rejectReason, null, "nothing is refused");
    const status = ok(await call(inwardExt.get({ nextUrl: new URL("http://localhost/api/grn/x/qc-status") } as unknown as NextRequest, ["grn", String(g.id), "qc-status"], users.staff)));
    assert.equal(status.lines[0].maxAccepted, 20);
    assert.equal(status.lines[0].defaultAccepted, 20);
    const before = await balance(ids.rm, ids["WH-RM"]);
    ok(await accept(g.id));
    const [line] = await linesOf(g.id);
    assert.equal(Number(line.qtyAccepted), 20);
    assert.equal(Number(line.qtyRejected), 0);
    assert.equal(await balance(ids.rm, ids["WH-RM"]), before + 20);
  });

  it("review: under the gate only a rejection typed at acceptance needs a reason", async () => {
    // a rejection already on the line's data (legacy / vendor row) is implicit
    const legacy = await prisma.gRN.create({ data: { number: "GRN-IQC-IMPL", date: D(date), partyId: ids.supplier, lines: { create: [{ itemId: ids.plain, qty: 5, qtyRejected: 2, rate: 20 }] } } });
    ok(await accept(legacy.id));
    const [line] = await linesOf(legacy.id);
    assert.equal(Number(line.qtyAccepted), 3);
    assert.equal(Number(line.qtyRejected), 2);
    const typed = ok(await grn({ lines: [{ itemId: ids.plain, qty: 4, rate: 20 }] }));
    const [typedLine] = await linesOf(typed.id);
    rejected(await accept(typed.id, { accepted: { [typedLine.id]: 3 } }), 422, /Give a rejection reason for HW-NUT-T/);
    ok(await accept(typed.id, { accepted: { [typedLine.id]: 3 }, rejectionReasons: { [typedLine.id]: "Thread damage" } }));
    assert.equal((await linesOf(typed.id))[0].rejectReason, "Thread damage");
  });

  it("review: cancel also refuses a GRN whose lots are linked by source only", async () => {
    await setGate(false);
    const g = ok(await grn({ lines: [{ itemId: ids.plain, qty: 3, rate: 10 }] }));
    ok(await accept(g.id));
    const lot = await prisma.inventoryLot.findFirstOrThrow({ where: { lotNo: "PL-LOT-1" } });
    await prisma.inventoryLot.update({ where: { id: lot.id }, data: { grnLineId: null, sourceType: "GRN", sourceId: g.id } });
    rejected(await extPost(["grn", g.id, "cancel"], { reason: "Duplicate" }, users.admin), 409, /Lots were recorded/);
    assert.equal((await prisma.gRN.findUniqueOrThrow({ where: { id: g.id } })).status, "ACCEPTED");
  });
});
