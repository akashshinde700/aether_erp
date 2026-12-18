import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { can } from "../src/lib/permissions";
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

it("issue slips, production analytics and employee DTOs enforce their resource scope", async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { createIssueSlip } = await import("../src/server/api/misc");
    const { runAction } = await import("../src/server/api/actions");
    const { listResource } = await import("../src/server/api/masters");
    const {
      assignmentWhereForUser, issueSlipWhereForUser, jobcardWhereForUser, productionBatchWhereForUser,
    } = await import("../src/lib/scoping");

    const date = new Date("2026-12-18T09:00:00.000Z");
    const department = await prisma.department.create({ data: { code: "SCOPE", name: "Scope department" } });
    const otherDepartment = await prisma.department.create({ data: { code: "OTHER", name: "Other department" } });
    const adminRow = await prisma.user.create({ data: { email: "scope-admin@test", name: "Scope Admin", role: "ADMIN", passwordHash: "unused" } });
    const op1Row = await prisma.user.create({ data: { email: "scope-op1@test", name: "Operator One", role: "OPERATOR", departmentId: department.id, passwordHash: "unused" } });
    const op2Row = await prisma.user.create({ data: { email: "scope-op2@test", name: "Operator Two", role: "OPERATOR", departmentId: otherDepartment.id, passwordHash: "unused" } });
    const headRow = await prisma.user.create({ data: { email: "scope-head@test", name: "Department Head", role: "DEPARTMENT_HEAD", departmentId: department.id, passwordHash: "unused" } });
    const asUser = (row: { id: number; email: string; name: string; role: string; departmentId?: number | null }): SessionUser => ({
      id: row.id, email: row.email, name: row.name, role: row.role as SessionUser["role"], departmentId: row.departmentId,
    });
    const admin = asUser(adminRow);
    const op1 = asUser(op1Row);
    const op2 = asUser(op2Row);
    const head = asUser(headRow);
    const ownCard = await prisma.jobcard.create({ data: { number: "JC-SCOPE-OWN", date, itemDescription: "Own", qtyOrdered: 1, assignedOperatorId: op1.id } });
    const otherCard = await prisma.jobcard.create({ data: { number: "JC-SCOPE-OTHER", date, itemDescription: "Other", qtyOrdered: 1, assignedOperatorId: op2.id } });
    const item = await prisma.item.create({ data: { code: "SCOPE-ITEM", name: "Scope item", type: "RAW_MATERIAL" } });
    const store = await prisma.warehouse.create({ data: { code: "WH-STORE", name: "Store" } });
    const bay = await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Bay" } });
    const openingDate = new Date("2020-01-01T00:00:00.000Z");
    await prisma.stockLedger.create({ data: { itemId: item.id, warehouseId: store.id, date: openingDate, refType: "OPENING", refId: 1, refNo: "OPEN", qtyIn: 20, balance: 20 } });
    await prisma.stockLedger.create({ data: { itemId: item.id, warehouseId: bay.id, date: openingDate, refType: "OPENING", refId: 1, refNo: "OPEN", qtyIn: 20, balance: 20 } });

    const makeSlip = (number: string, jobcardId: number) => prisma.issueSlip.create({
      data: { number, date, warehouseId: store.id, bay: "BAY-01", jobcardId, status: "ISSUED", lines: { create: { itemId: item.id, qty: 2 } } },
      include: { lines: true },
    });
    const ownSlip = await makeSlip("IS-SCOPE-OWN", ownCard.id);
    const otherSlip = await makeSlip("IS-SCOPE-OTHER", otherCard.id);
    const legacySlip = await prisma.issueSlip.create({ data: { number: "IS-SCOPE-LEGACY", date, warehouseId: store.id, bay: "BAY-02", status: "ISSUED" } });

    const ownList = ok(await call(listResource("issue-slips", op1)));
    assert.deepEqual(ownList.map((row: Json) => row.id), [ownSlip.id]);
    const adminList = ok(await call(listResource("issue-slips", admin)));
    assert.equal(adminList.length, 3, "unscoped administrative lists retain legacy rows");
    assert.equal(await prisma.issueSlip.count({ where: await issueSlipWhereForUser(op1) }), 1);
    rejected(await call(runAction("issue-slips", otherSlip.id, "consume", undefined, {}, op1)), 404);
    assert.equal((await prisma.issueSlip.findUniqueOrThrow({ where: { id: otherSlip.id } })).status, "ISSUED");
    rejected(await call(runAction("issue-slips", legacySlip.id, "consume", undefined, {}, op1)), 404);
    ok(await call(runAction("issue-slips", ownSlip.id, "consume", undefined, {}, op1)));
    assert.equal((await prisma.issueSlip.findUniqueOrThrow({ where: { id: ownSlip.id } })).status, "CONSUMED");

    rejected(await call(createIssueSlip({ date, warehouseId: store.id, bay: "BAY-01", lines: [{ itemId: item.id, qty: 1 }] }, op1)), 400);
    rejected(await call(createIssueSlip({ date, warehouseId: store.id, bay: "BAY-01", jobcardId: otherCard.id, lines: [{ itemId: item.id, qty: 1 }] }, op1)), 403);
    ok(await call(createIssueSlip({ date, warehouseId: store.id, bay: "BAY-01", jobcardId: ownCard.id, lines: [{ itemId: item.id, qty: 1 }] }, op1)));

    await prisma.productionBatch.create({ data: { number: "PB-SCOPE-OWN", date, jobcardId: ownCard.id, itemId: item.id, qtyPlanned: 1 } });
    await prisma.productionBatch.create({ data: { number: "PB-SCOPE-OTHER", date, jobcardId: otherCard.id, itemId: item.id, qtyPlanned: 1 } });
    await prisma.productionBatch.create({ data: { number: "PB-SCOPE-LEGACY", date, itemId: item.id, qtyPlanned: 1 } });
    assert.equal(await prisma.productionBatch.count({ where: await productionBatchWhereForUser(op1) }), 1);
    assert.equal(await prisma.jobcard.count({ where: await jobcardWhereForUser(op1) }), 1);

    const attachment = await prisma.attachment.create({ data: { refType: "JOBCARD", refId: ownCard.id, filename: "scope.pdf", storedName: "scope.pdf", mimeType: "application/pdf", size: 1 } });
    const ownAssignment = await prisma.assignment.create({ data: { attachmentId: attachment.id, assignedById: admin.id, assignedToId: op1.id, departmentId: department.id } });
    const otherAssignment = await prisma.assignment.create({ data: { attachmentId: attachment.id, assignedById: admin.id, assignedToId: op2.id, departmentId: otherDepartment.id } });
    assert.deepEqual((await prisma.assignment.findMany({ where: await assignmentWhereForUser(op1), select: { id: true } })).map((row) => row.id), [ownAssignment.id]);
    assert.deepEqual((await prisma.assignment.findMany({ where: await assignmentWhereForUser(head), select: { id: true } })).map((row) => row.id), [ownAssignment.id]);
    assert.equal(otherAssignment.assignedToId, op2.id);

    await prisma.employee.create({ data: { code: "EMP-SECRET", name: "Private Employee", email: "private@test", phone: "123", salary: 999999, joinDate: date } });
    const employees = ok(await call(listResource("employees", admin)));
    assert.equal(employees.length, 1);
    assert.deepEqual(Object.keys(employees[0]).sort(), ["code", "department", "designation", "id", "isActive", "joinDate", "name", "phone"].sort());
    assert.equal("salary" in employees[0], false);
    assert.equal("email" in employees[0], false);

    assert.equal(can("PROJECT_ENGINEER", "analytics-production", "read"), true);
    assert.equal(can("PROJECT_ENGINEER", "analytics-sales", "read"), false);
    assert.equal(can("PROJECT_ENGINEER", "analytics-inventory", "read"), false);
    assert.equal(can("DEPARTMENT_HEAD", "analytics-sales", "read"), false);
    assert.equal(can("STAFF", "analytics-sales", "read"), true);
  } finally {
    await db.cleanup();
  }
});
