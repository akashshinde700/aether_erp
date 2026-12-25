import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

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
function rejected(result: CallResult, status: number): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error);
}

it("quality sources are resolved and row-scoped on create, result and list", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const { listResource } = await import("../src/server/api/masters");
    const { qualityAccessError, qualityWhereForUser } = await import("../src/server/api/qualitySource");
    const date = new Date("2026-12-18T09:00:00.000Z");
    const department = await prisma.department.create({ data: { code: "QC-DEPT", name: "QC department" } });
    const adminRow = await prisma.user.create({ data: { email: "qc-admin@test", name: "QC Admin", role: "ADMIN", passwordHash: "unused" } });
    const op1Row = await prisma.user.create({ data: { email: "qc-op1@test", name: "QC Operator 1", role: "OPERATOR", departmentId: department.id, passwordHash: "unused" } });
    const op2Row = await prisma.user.create({ data: { email: "qc-op2@test", name: "QC Operator 2", role: "OPERATOR", departmentId: department.id, passwordHash: "unused" } });
    const asUser = (row: { id: number; email: string; name: string; role: string; departmentId?: number | null }): SessionUser => ({
      id: row.id, email: row.email, name: row.name, role: row.role as SessionUser["role"], departmentId: row.departmentId,
    });
    const admin = asUser(adminRow);
    const op1 = asUser(op1Row);
    const op2 = asUser(op2Row);
    const ownCard = await prisma.jobcard.create({
      data: { number: "JC-QC-OWN", date, itemDescription: "Own card", qtyOrdered: 1, assignedOperatorId: op1.id, status: "IN_PROGRESS" },
    });
    const otherCard = await prisma.jobcard.create({
      data: { number: "JC-QC-OTHER", date, itemDescription: "Other card", qtyOrdered: 1, assignedOperatorId: op2.id, status: "IN_PROGRESS" },
    });
    const lines = [{ parameter: "Diameter", expected: "10 mm", actual: "10.01 mm", result: "PASS" }];
    const created = ok(await call(createDoc("quality", { date, refType: "JOBCARD", refNo: ownCard.number, lines }, op1)));
    const qc = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: Number(created.id) }, include: { lines: true } });
    assert.equal(qc.jobcardId, ownCard.id);
    assert.equal(qc.refNo, ownCard.number);

    const beforeCrossCreate = await prisma.qualityCheck.count();
    rejected(await call(createDoc("quality", { date, refType: "JOBCARD", refNo: otherCard.number, lines }, op1)), 403);
    assert.equal(await prisma.qualityCheck.count(), beforeCrossCreate);
    rejected(await call(createDoc("quality", { date, refType: "JOBCARD", refNo: "NOT-A-DOCUMENT", lines }, admin)), 404);
    rejected(await call(runAction("quality", qc.id, "result", undefined, { result: "PASS", lineResult: "PASS" }, op2)), 403);
    assert.equal((await prisma.qualityCheck.findUniqueOrThrow({ where: { id: qc.id } })).result, "PENDING");

    const ownList = ok(await call(listResource("quality", op1)));
    const otherList = ok(await call(listResource("quality", op2)));
    assert.ok(ownList.some((row: Json) => row.id === qc.id));
    assert.ok(!otherList.some((row: Json) => row.id === qc.id));
    const scopedWhere = await qualityWhereForUser(op2);
    assert.equal(await prisma.qualityCheck.count({ where: scopedWhere }), 0);
    assert.equal((await qualityAccessError(op2, qc))?.status, 403);
    assert.equal(await qualityAccessError(op1, qc), null);

    rejected(await call(runAction("quality", qc.id, "result", undefined, { result: "PASS", lineResult: "PASS" }, op1)), 422);
    ok(await call(runAction("quality", qc.id, "result", undefined, {
      result: "PASS", lineResults: { [qc.lines[0].id]: { result: "PASS", actual: "10.01 mm" } },
    }, op1)));
    const completedQc = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: qc.id }, include: { lines: true } });
    assert.equal(completedQc.result, "PASS");
    assert.equal(completedQc.lines[0].result, "PASS");
    assert.equal(completedQc.lines[0].actual, "10.01 mm");

    // A vendor work-order GRN check stores the work order's jobcard too; its result can still be recorded,
    // and that jobcard still scopes operators.
    const vendor = await prisma.party.create({ data: { code: "S-QC-1", name: "QC Platers", type: "SUPPLIER" } });
    const vwo = await prisma.vendorWorkOrder.create({ data: { number: "VWO-QC-1", date, partyId: vendor.id, jobcardId: ownCard.id } });
    const grn = await prisma.gRN.create({ data: { number: "GRN-QC-VWO", date, partyId: vendor.id, vendorWorkOrderId: vwo.id } });
    const grnCreated = ok(await call(createDoc("quality", { date, refType: "GRN", grnId: grn.id, lines }, op1)));
    const grnQc = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: Number(grnCreated.id) }, include: { lines: true } });
    assert.deepEqual([grnQc.refType, grnQc.grnId, grnQc.jobcardId], ["GRN", grn.id, ownCard.id]);
    assert.equal(await qualityAccessError(admin, grnQc), null);
    assert.equal(await qualityAccessError(op1, grnQc), null);
    assert.equal((await qualityAccessError(op2, grnQc))?.status, 403);
    const grnResult = { result: "FAIL", lineResults: { [grnQc.lines[0].id]: { result: "FAIL", actual: "10.2 mm" } } };
    rejected(await call(runAction("quality", grnQc.id, "result", undefined, grnResult, op2)), 403);
    ok(await call(runAction("quality", grnQc.id, "result", undefined, grnResult, op1)));
    assert.equal((await prisma.qualityCheck.findUniqueOrThrow({ where: { id: grnQc.id } })).result, "FAIL");
  } finally {
    await db.cleanup();
  }
});
