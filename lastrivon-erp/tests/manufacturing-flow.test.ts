import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";
import { jobworkPendingQty } from "../src/lib/jobworkQuantities";

async function run() {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {

// Import application services only after the test client has been installed in
// db.ts's development global. No module above this point imports src/lib/db.ts.
const { explodeBom } = await import("../src/lib/bom");
const { postMovement, currentBalance } = await import("../src/lib/stock");
const { createDoc } = await import("../src/server/api/documents");
const { runAction, runOperationStatus } = await import("../src/server/api/actions");
const { createAssignment, createDepartmentTasks } = await import("../src/server/api/assignments");
const { assignOperationTasks } = await import("../src/server/api/operationTasks");
const {
  createVendorWorkOrder,
  issueVendorWorkOrder,
  createVendorDelivery,
  listVendorWorkOrders,
} = await import("../src/server/api/vendorFlow");
const { unreadCount, markNotificationsRead } = await import("../src/server/api/misc");

// Integration services return different JSON shapes per endpoint.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DynamicJson = any;
type CallResult = { status: number; body: DynamicJson };
async function call(promise: Promise<Response>): Promise<CallResult> {
  try {
    const response = await promise;
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult, expected = 200): DynamicJson {
  assert.ok(result.status >= 200 && result.status < 300, `Expected ${expected}, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status = 409): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "Expected a useful domain error");
}

  const date = new Date("2026-12-18T09:00:00.000Z");
  const main = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main" } });
  const rm = await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material" } });
  const fg = await prisma.warehouse.create({ data: { code: "WH-FG", name: "Finished goods" } });
  const supplierA = await prisma.party.create({ data: { code: "SUP-A", name: "Supplier A", type: "SUPPLIER" } });
  const supplierB = await prisma.party.create({ data: { code: "SUP-B", name: "Supplier B", type: "SUPPLIER" } });
  const department = await prisma.department.create({ data: { code: "MACH", name: "Machining" } });
  const passwordHash = "not-used-by-service-tests";
  const adminRow = await prisma.user.create({ data: { email: "admin@test", name: "Admin", role: "ADMIN", passwordHash } });
  const peRow = await prisma.user.create({ data: { email: "pe@test", name: "PE", role: "PROJECT_ENGINEER", passwordHash } });
  const dhRow = await prisma.user.create({ data: { email: "dh@test", name: "DH", role: "DEPARTMENT_HEAD", departmentId: department.id, passwordHash } });
  const op1Row = await prisma.user.create({ data: { email: "op1@test", name: "Operator One", role: "OPERATOR", departmentId: department.id, passwordHash } });
  const op2Row = await prisma.user.create({ data: { email: "op2@test", name: "Operator Two", role: "OPERATOR", departmentId: department.id, passwordHash } });
  const vendorARow = await prisma.user.create({ data: { email: "a@vendor", name: "Vendor A", role: "VENDOR", partyId: supplierA.id, passwordHash } });
  const vendorBRow = await prisma.user.create({ data: { email: "b@vendor", name: "Vendor B", role: "VENDOR", partyId: supplierB.id, passwordHash } });
  await prisma.department.update({ where: { id: department.id }, data: { headUserId: dhRow.id } });
  const asUser = (row: { id: number; email: string; name: string; role: string; departmentId?: number | null; partyId?: number | null }): SessionUser => ({
    id: row.id, email: row.email, name: row.name, role: row.role as SessionUser["role"], departmentId: row.departmentId, partyId: row.partyId,
  });
  const admin = asUser(adminRow);
  const pe = asUser(peRow);
  const dh = asUser(dhRow);
  const op1 = asUser(op1Row);
  const op2 = asUser(op2Row);
  const vendorA = asUser(vendorARow);
  const vendorB = asUser(vendorBRow);

  // Vendor notifications are available to the portal but remain strictly own-scoped.
  const vendorANote = await prisma.notification.create({ data: { userId: vendorARow.id, type: "INFO", title: "Vendor A only" } });
  const vendorBNote = await prisma.notification.create({ data: { userId: vendorBRow.id, type: "INFO", title: "Vendor B only" } });
  assert.equal(ok(await call(unreadCount(vendorA))).count, 1);
  assert.equal(ok(await call(unreadCount(vendorB))).count, 1);
  rejected(await call(markNotificationsRead(vendorA, vendorBNote.id)), 404);
  assert.equal((await prisma.notification.findUniqueOrThrow({ where: { id: vendorBNote.id } })).isRead, false);
  ok(await call(markNotificationsRead(vendorA, vendorANote.id)));
  assert.equal(ok(await call(unreadCount(vendorA))).count, 0);
  assert.equal(ok(await call(unreadCount(vendorB))).count, 1);

  const raw = await prisma.item.create({ data: { code: "RAW", name: "Raw sheet", type: "RAW_MATERIAL" } });
  const direct = await prisma.item.create({ data: { code: "DIRECT", name: "Direct consumable", type: "CONSUMABLE" } });
  const sub = await prisma.item.create({ data: { code: "SUB", name: "Sub assembly", type: "SEMI_FINISHED" } });
  const part = await prisma.item.create({ data: { code: "PART", name: "Machined part", type: "SEMI_FINISHED" } });
  const finished = await prisma.item.create({ data: { code: "FG", name: "Finished product", type: "FINISHED" } });
  const subBom = await prisma.bom.create({
    data: { code: "BOM-SUB", name: "Sub BOM", finishedItemId: sub.id, items: { create: [{ itemId: raw.id, qty: 3 }, { itemId: part.id, qty: 1 }] } },
  });
  const rootBom = await prisma.bom.create({
    data: { code: "BOM-FG", name: "Finished BOM", finishedItemId: finished.id, items: { create: [{ itemId: sub.id, qty: 1 }, { itemId: direct.id, qty: 2 }] } },
  });
  assert.ok(subBom.id > 0);

  const explosion = await explodeBom(rootBom.id, 2, prisma);
  assert.equal(explosion.leaves.length, 3);
  assert.deepEqual(
    Object.fromEntries(explosion.leaves.map((leaf) => [leaf.itemCode, leaf.qtyPlanned])),
    { RAW: 6, PART: 2, DIRECT: 4 },
  );
  assert.ok(explosion.leaves.every((leaf) => leaf.bomPath.includes("→")));
  assert.equal(explosion.tree.requiredQty, 2);
  assert.equal(explosion.tree.qtyPerUnit, 1);
  const subNode = explosion.tree.children.find((node) => node.itemCode === "SUB")!;
  const rawNode = subNode.children.find((node) => node.itemCode === "RAW")!;
  const directNode = explosion.tree.children.find((node) => node.itemCode === "DIRECT")!;
  assert.equal(subNode.requiredQty, 2);
  assert.equal(subNode.qtyPerUnit, 1);
  assert.equal(rawNode.requiredQty, 6);
  assert.equal(rawNode.qtyPerUnit, 3);
  assert.equal(directNode.requiredQty, 4);
  assert.equal(directNode.qtyPerUnit, 2);

  // A direct database edit can still introduce a cycle; explosion must fail closed.
  await prisma.bom.create({ data: { code: "BOM-CYCLE", name: "Cycle", finishedItemId: direct.id, items: { create: { itemId: finished.id, qty: 1 } } } });
  await assert.rejects(() => explodeBom(rootBom.id, 1, prisma), /Circular BOM detected/);
  await prisma.bom.delete({ where: { code: "BOM-CYCLE" } });

  const jobcard = await prisma.jobcard.create({
    data: {
      number: "JC-TEST-1", date, itemId: finished.id, itemDescription: "Finished product", qtyOrdered: 2,
      status: "IN_PROGRESS", projectEngineerId: pe.id,
    },
  });
  const productionResult = ok(await call(createDoc("production", {
    itemId: finished.id, bomId: rootBom.id, qtyPlanned: 2, jobcardId: jobcard.id, date,
  }, admin)), 201);
  const productionId = Number(productionResult.id);
  const planned = await prisma.productionBatch.findUniqueOrThrow({ where: { id: productionId }, include: { materials: true } });
  assert.equal(planned.materials.length, 3);
  assert.ok(planned.materials.every((material) => material.bomPath && material.bomItemId));

  rejected(await call(runAction("production", productionId, "complete", undefined, { qtyProduced: 2 }, admin)), 422);
  assert.equal((await prisma.productionBatch.findUniqueOrThrow({ where: { id: productionId } })).status, "PLANNED");
  for (const [item, warehouse, qty] of [[raw, rm, 100], [direct, rm, 100], [part, rm, 100], [part, main, 100]] as const) {
    await postMovement({ itemId: item.id, warehouseId: warehouse.id, date, refType: "OPENING", qtyIn: qty }, prisma);
  }
  const consumed = Object.fromEntries(planned.materials.map((material) => [String(material.id), Number(material.qtyPlanned)]));
  const warehouses = Object.fromEntries(planned.materials.map((material) => [String(material.id), rm.id]));
  const completionDate = new Date("2026-12-19T00:00:00.000Z");
  ok(await call(runAction("production", productionId, "complete", undefined, {
    qtyProduced: 1, qtyRejected: 1, consumed, warehouses: { ...warehouses, finished: fg.id }, date: completionDate,
  }, admin)));
  // Stock posts on the completion date (not the planning date) and the date is stored.
  assert.equal((await prisma.productionBatch.findUniqueOrThrow({ where: { id: productionId } })).completedAt?.toISOString(), completionDate.toISOString());
  const productionRows = await prisma.stockLedger.findMany({ where: { refId: productionId, refType: { in: ["PRODUCTION_IN", "PRODUCTION_CONSUME"] } } });
  assert.ok(productionRows.length > 0 && productionRows.every((row) => row.date.toISOString() === completionDate.toISOString()));
  assert.equal(await prisma.journalEntry.count(), 0, "Production consumption/output is value-neutral inside Stock (no journal)");
  assert.equal(await currentBalance(finished.id, fg.id, prisma), 1, "Rejected output must not enter finished stock");
  assert.equal(await currentBalance(raw.id, rm.id, prisma), 94);
  assert.equal(await currentBalance(direct.id, rm.id, prisma), 96);

  const reworkResult = ok(await call(runAction("production", productionId, "rework", undefined, {
    qtyPlanned: 1, reason: "Rework rejected finished unit", date,
  }, admin)), 201);
  const productionReworkId = Number(reworkResult.id);
  assert.equal(await currentBalance(finished.id, fg.id, prisma), 1, "Planning rework must not post stock");
  const reworkPlanned = await prisma.productionBatch.findUniqueOrThrow({ where: { id: productionReworkId }, include: { materials: true } });
  ok(await call(runAction("production", productionReworkId, "complete", undefined, {
    qtyProduced: 1,
    consumed: Object.fromEntries(reworkPlanned.materials.map((material) => [String(material.id), Number(material.qtyPlanned)])),
    warehouses: { ...Object.fromEntries(reworkPlanned.materials.map((material) => [String(material.id), rm.id])), finished: fg.id },
  }, admin)));
  assert.equal(await currentBalance(finished.id, fg.id, prisma), 2);
  const { businessDay } = await import("../src/lib/format");
  assert.equal((await prisma.productionBatch.findUniqueOrThrow({ where: { id: productionReworkId } })).completedAt?.toISOString(), businessDay().toISOString(),
    "Without a date, completion posts on today's IST business day");

  const attachment = await prisma.attachment.create({
    data: { refType: "JOBCARD", refId: jobcard.id, filename: "assembly.pdf", storedName: "assembly-test.pdf", mimeType: "application/pdf", size: 100 },
  });
  const parentResult = ok(await call(createAssignment({
    attachmentId: attachment.id, assignedToId: dh.id, departmentId: department.id, pageNumbers: [1, 2], instructions: "Review both pages",
  }, pe)), 201);
  const parentId = Number(parentResult.id);
  rejected(await call(createDepartmentTasks({
    parentAssignmentId: parentId, operatorIds: [op1.id, op2.id], pageNumbers: [1, 2], instructions: "Duplicate pages",
  }, dh)), 422);
  const delegated1 = ok(await call(createDepartmentTasks({
    parentAssignmentId: parentId, operatorIds: [op1.id], pageNumbers: [1], instructions: "Machine page 1",
  }, dh)), 201);
  const delegated2 = ok(await call(createDepartmentTasks({
    parentAssignmentId: parentId, operatorIds: [op2.id], pageNumbers: [2], instructions: "Inspect page 2",
  }, dh)), 201);
  rejected(await call(createDepartmentTasks({
    parentAssignmentId: parentId, operatorIds: [op2.id], pageNumbers: [1], instructions: "Overlapping page",
  }, dh)), 409);
  rejected(await call(createAssignment({
    attachmentId: attachment.id, parentAssignmentId: parentId, assignedToId: op2.id, departmentId: department.id, pageNumbers: [1],
  }, dh)), 409);
  const childIds = [Number(delegated1.ids[0]), Number(delegated2.ids[0])];

  for (const [index, operator] of [op1, op2].entries()) {
    const childId = childIds[index];
    ok(await call(runAction("assignments", childId, "start", undefined, {}, operator)));
    ok(await call(runAction("assignments", childId, "complete", undefined, { completionRemarks: `Submitted by ${operator.name}` }, operator)));
    assert.equal((await prisma.assignment.findUniqueOrThrow({ where: { id: childId } })).status, "SUBMITTED");
  }
  rejected(await call(runAction("assignments", parentId, "complete", undefined, { completionRemarks: "Too early" }, dh)), 409);
  ok(await call(runAction("assignments", childIds[0], "approve", undefined, { remarks: "Looks good" }, dh)));
  rejected(await call(runAction("assignments", childIds[0], "rework", undefined, {}, dh)), 422);
  ok(await call(runAction("assignments", childIds[0], "rework", undefined, { reworkReason: "Page 2 dimension missed" }, dh)));
  assert.equal((await prisma.assignment.findUniqueOrThrow({ where: { id: childIds[0] } })).revision, 2);
  ok(await call(runAction("assignments", childIds[0], "start", undefined, {}, op1)));
  ok(await call(runAction("assignments", childIds[0], "complete", undefined, { completionRemarks: "Corrected page 2" }, op1)));
  ok(await call(runAction("assignments", childIds[0], "approve", undefined, { remarks: "Corrected" }, dh)));
  ok(await call(runAction("assignments", childIds[1], "approve", undefined, { remarks: "Approved" }, dh)));
  ok(await call(runAction("assignments", parentId, "complete", undefined, { completionRemarks: "Department complete" }, dh)));
  assert.equal((await prisma.assignment.findUniqueOrThrow({ where: { id: parentId } })).status, "SUBMITTED");
  ok(await call(runAction("assignments", parentId, "approve", undefined, { remarks: "Project review approved" }, pe)));
  assert.ok(await prisma.assignmentEvent.count({ where: { assignmentId: childIds[0], action: "REWORK" } }) >= 1);

  // Legacy mixed chains must still protect an active delegated leaf even when
  // its parent is cancelled; looking only at parentAssignmentId=null misses it.
  const legacyAttachment = await prisma.attachment.create({
    data: { refType: "JOBCARD", refId: jobcard.id, filename: "legacy.pdf", storedName: "legacy-test.pdf", mimeType: "application/pdf", size: 100 },
  });
  const legacyParent = await prisma.assignment.create({
    data: { attachmentId: legacyAttachment.id, assignedById: pe.id, assignedToId: dh.id, departmentId: department.id, pageNumbers: JSON.stringify([1, 2]), status: "CANCELLED" },
  });
  const legacyChild = await prisma.assignment.create({
    data: { attachmentId: legacyAttachment.id, parentAssignmentId: legacyParent.id, assignedById: dh.id, assignedToId: op1.id, departmentId: department.id, pageNumbers: JSON.stringify([1]), status: "ASSIGNED" },
  });
  rejected(await call(createAssignment({
    attachmentId: legacyAttachment.id, assignedToId: op2.id, departmentId: department.id, pageNumbers: [1],
  }, admin)), 409);
  await prisma.assignment.updateMany({ where: { attachmentId: legacyAttachment.id }, data: { status: "CANCELLED" } });
  assert.equal(legacyChild.status, "ASSIGNED");

  // Concurrent direct creates must not both claim the same drawing pages.
  const raceAttachment = await prisma.attachment.create({
    data: { refType: "JOBCARD", refId: jobcard.id, filename: "race.pdf", storedName: "race-test.pdf", mimeType: "application/pdf", size: 100 },
  });
  const directRace = await Promise.all([op1, op2].map((operator) => call(createAssignment({
    attachmentId: raceAttachment.id, assignedToId: operator.id, departmentId: department.id, pageNumbers: [3],
  }, admin))));
  assert.equal(directRace.filter((result) => result.status === 201).length, 1, JSON.stringify(directRace));
  assert.equal(directRace.filter((result) => result.status === 409).length, 1, JSON.stringify(directRace));
  await prisma.assignment.updateMany({ where: { attachmentId: raceAttachment.id }, data: { status: "CANCELLED" } });

  // The delegation path uses the same serialization and overlap guarantee.
  const raceParentResult = ok(await call(createAssignment({
    attachmentId: raceAttachment.id, assignedToId: dh.id, departmentId: department.id, pageNumbers: [1, 2],
  }, pe)), 201);
  const raceParentId = Number(raceParentResult.id);
  const delegatedRace = await Promise.all([op1, op2].map((operator) => call(createDepartmentTasks({
    parentAssignmentId: raceParentId, operatorIds: [operator.id], pageNumbers: [1], instructions: "Concurrent page claim",
  }, dh))));
  assert.equal(delegatedRace.filter((result) => result.status === 201).length, 1, JSON.stringify(delegatedRace));
  assert.equal(delegatedRace.filter((result) => result.status === 409).length, 1, JSON.stringify(delegatedRace));
  assert.equal(await prisma.assignment.count({ where: { attachmentId: raceAttachment.id, parentAssignmentId: raceParentId, status: { not: "CANCELLED" } } }), 1);
  await prisma.assignment.updateMany({ where: { attachmentId: raceAttachment.id }, data: { status: "CANCELLED" } });

  const operation = await prisma.jobcardOperation.create({ data: { jobcardId: jobcard.id, processName: "CNC machining", sequence: 1, departmentId: department.id } });
  ok(await call(assignOperationTasks(jobcard.id, operation.id, { userIds: [op1.id, op2.id], departmentId: department.id, instructions: "Follow setup sheet" }, dh)), 201);
  const tasks = await prisma.jobcardOperationAssignee.findMany({ where: { operationId: operation.id }, orderBy: { userId: "asc" } });
  assert.equal(tasks.length, 2);
  for (const task of tasks) {
    const operator = task.userId === op1.id ? op1 : op2;
    ok(await call(runAction("operation-tasks", task.id, "start", undefined, {}, operator)));
    rejected(await call(runAction("operation-tasks", task.id, "approve", undefined, { remarks: "Self approval" }, operator)), 403);
    ok(await call(runAction("operation-tasks", task.id, "submit", undefined, { remarks: "Operation submitted" }, operator)));
  }
  rejected(await call(runOperationStatus(jobcard.id, operation.id, { status: "COMPLETED" }, admin)), 409);
  for (const task of tasks) ok(await call(runAction("operation-tasks", task.id, "approve", undefined, { remarks: "Operation approved" }, dh)));
  assert.equal((await prisma.jobcardOperation.findUniqueOrThrow({ where: { id: operation.id } })).status, "COMPLETED");

  // Vendor work order: two partial issues, two return deliveries and QC splits.
  const otherDepartment = await prisma.department.create({ data: { code: "OTHER", name: "Other department" } });
  const otherOperator = await prisma.user.create({ data: { email: "other-op@test", name: "Other operator", role: "OPERATOR", departmentId: otherDepartment.id, passwordHash } });
  const otherAttachment = await prisma.attachment.create({ data: { refType: "JOBCARD", refId: jobcard.id, filename: "other.pdf", storedName: "other-test.pdf", mimeType: "application/pdf", size: 100 } });
  const otherAssignment = await prisma.assignment.create({ data: { attachmentId: otherAttachment.id, assignedById: pe.id, assignedToId: otherOperator.id, departmentId: otherDepartment.id } });
  rejected(await call(createVendorWorkOrder({
    partyId: supplierA.id, jobcardId: jobcard.id, assignmentId: otherAssignment.id, departmentId: department.id, date,
    lines: [{ itemId: part.id, description: "Cross-department guess", qtyOrdered: 1, rate: 0, gstRate: 0 }],
  }, dh)), 403);
  await prisma.assignment.update({ where: { id: otherAssignment.id }, data: { status: "CANCELLED" } });

  const vwoResult = ok(await call(createVendorWorkOrder({
    partyId: supplierA.id, jobcardId: jobcard.id, assignmentId: parentId, departmentId: department.id, date,
    instructions: "Machine to drawing", lines: [{ itemId: part.id, description: "Machined part", drawingNumber: "D-1", qtyOrdered: 10, rate: 0, gstRate: 0 }],
  }, admin)), 201);
  const vwoId = Number(vwoResult.id);
  const vwoLine = await prisma.vendorWorkOrderLine.findFirstOrThrow({ where: { workOrderId: vwoId } });
  const stockBeforeIssue = await currentBalance(part.id, main.id, prisma);
  ok(await call(issueVendorWorkOrder(vwoId, { warehouseId: main.id, date, lines: [{ workOrderLineId: vwoLine.id, qty: 6 }] }, admin)));
  ok(await call(issueVendorWorkOrder(vwoId, { warehouseId: main.id, date, lines: [{ workOrderLineId: vwoLine.id, qty: 4 }] }, admin)));
  assert.equal(await currentBalance(part.id, main.id, prisma), stockBeforeIssue - 10);
  rejected(await call(issueVendorWorkOrder(vwoId, { warehouseId: main.id, date, lines: [{ workOrderLineId: vwoLine.id, qty: 1 }] }, admin)), 422);
  assert.equal(await prisma.jobworkChallan.count({ where: { vendorWorkOrderId: vwoId } }), 2);

  const grnCountBeforeCrossParty = await prisma.gRN.count();
  rejected(await call(createVendorDelivery({ workOrderId: vwoId, date, lines: [{ workOrderLineId: vwoLine.id, qty: 1 }] }, vendorB)), 404);
  assert.equal(await prisma.gRN.count(), grnCountBeforeCrossParty);
  const delivery1 = ok(await call(createVendorDelivery({ workOrderId: vwoId, date, lines: [{ workOrderLineId: vwoLine.id, qty: 6 }] }, vendorA)), 201);
  rejected(await call(createVendorDelivery({ workOrderId: vwoId, date, lines: [{ workOrderLineId: vwoLine.id, qty: 5 }] }, vendorA)), 422);
  const delivery2 = ok(await call(createVendorDelivery({ workOrderId: vwoId, date, lines: [{ workOrderLineId: vwoLine.id, qty: 4 }] }, vendorA)), 201);
  ok(await call(runAction("vendor-work-orders", vwoId, "submit", undefined, {}, vendorA)));

  const grn1 = await prisma.gRN.findUniqueOrThrow({ where: { id: Number(delivery1.grnId) }, include: { lines: true } });
  const stockBeforeGrn1 = await currentBalance(part.id, main.id, prisma);
  rejected(await call(runAction("grn", grn1.id, "accept", undefined, {
    accepted: { [String(grn1.lines[0].id)]: 4 },
  }, admin)), 422);
  assert.equal((await prisma.gRN.findUniqueOrThrow({ where: { id: grn1.id } })).status, "PENDING");
  assert.equal(await currentBalance(part.id, main.id, prisma), stockBeforeGrn1, "Missing rejection reason must roll back stock and status");
  rejected(await call(runAction("grn", grn1.id, "accept", undefined, {
    accepted: { [String(grn1.lines[0].id)]: 7 }, rejectionReasons: { [String(grn1.lines[0].id)]: "Over receipt" },
  }, admin)), 422);
  ok(await call(runAction("grn", grn1.id, "accept", undefined, {
    accepted: { [String(grn1.lines[0].id)]: 4 }, rejectionReasons: { [String(grn1.lines[0].id)]: "Dimension out of tolerance" },
  }, admin)));
  assert.equal(await currentBalance(part.id, main.id, prisma), stockBeforeGrn1 + 4, "Only accepted GRN quantity enters stock");
  const rejection1 = await prisma.vendorRejection.findFirstOrThrow({ where: { grnLineId: grn1.lines[0].id } });
  assert.equal(Number(rejection1.qty), 2);
  const stockBeforeReturn = await currentBalance(part.id, main.id, prisma);
  ok(await call(runAction("vendor-rejections", rejection1.id, "dispose", undefined, { type: "RETURN", qty: 1, reason: "Return defective piece", date }, admin)));
  assert.equal(await currentBalance(part.id, main.id, prisma), stockBeforeReturn, "Rejected return must not post stock-out");
  const stockBeforeRework = await currentBalance(part.id, main.id, prisma);
  const reworkVwoResult = ok(await call(runAction("vendor-rejections", rejection1.id, "dispose", undefined, { type: "REWORK", qty: 1, reason: "Rework remaining defective piece", date }, admin)));
  const vendorReworkId = Number(reworkVwoResult.reworkWorkOrderId);
  // The rejected piece itself goes back for rework: no good stock is issued again.
  assert.equal(await currentBalance(part.id, main.id, prisma), stockBeforeRework, "Rework disposition must not post a JOBWORK_OUT of good stock");
  const reworkOrder = await prisma.vendorWorkOrder.findUniqueOrThrow({ where: { id: vendorReworkId }, include: { lines: true, deliveries: { include: { lines: true } }, jobworkChallans: true } });
  assert.equal(reworkOrder.status, "ISSUED");
  assert.equal(reworkOrder.parentWorkOrderId, vwoId);
  assert.equal(Number(reworkOrder.lines[0].qtySent), 1, "Rework line is pre-sent with the rejected quantity");
  assert.equal(reworkOrder.lines[0].warehouseId, main.id);
  assert.equal(reworkOrder.deliveries.length, 1);
  assert.equal(reworkOrder.deliveries[0].direction, "TO_VENDOR");
  assert.equal(Number(reworkOrder.deliveries[0].lines[0].qty), 1);
  assert.equal(Number(reworkVwoResult.deliveryId), reworkOrder.deliveries[0].id);
  assert.equal(await prisma.stockLedger.count({ where: { refType: "JOBWORK_OUT", refId: { in: reworkOrder.jobworkChallans.map((jw) => jw.id) } } }), 0);
  assert.equal((await prisma.vendorRejection.findUniqueOrThrow({ where: { id: rejection1.id } })).status, "RESOLVED");
  const returnedJobworkLine = await prisma.jobworkLine.findFirstOrThrow({ where: { vendorWorkOrderLineId: vwoLine.id, qtyReturned: { gt: 0 } } });
  assert.equal(Number(returnedJobworkLine.qtyReturned), 1, "Returned quantity is tracked as a rejected subset");
  rejected(await call(runAction("vendor-rejections", rejection1.id, "dispose", undefined, { type: "SCRAP", qty: 1, reason: "Duplicate after resolution", date }, admin)), 422);
  assert.equal(await prisma.vendorRejectionDisposition.count({ where: { rejectionId: rejection1.id } }), 2);

  const grn2 = await prisma.gRN.findUniqueOrThrow({ where: { id: Number(delivery2.grnId) }, include: { lines: true } });
  const stockBeforeGrn2 = await currentBalance(part.id, main.id, prisma);
  ok(await call(runAction("grn", grn2.id, "accept", undefined, {
    accepted: { [String(grn2.lines[0].id)]: 3 }, rejectionReasons: { [String(grn2.lines[0].id)]: "Surface damage" },
  }, admin)));
  assert.equal(await currentBalance(part.id, main.id, prisma), stockBeforeGrn2 + 3);
  const rejection2 = await prisma.vendorRejection.findFirstOrThrow({ where: { grnLineId: grn2.lines[0].id } });
  const stockBeforeScrap = await currentBalance(part.id, main.id, prisma);
  ok(await call(runAction("vendor-rejections", rejection2.id, "dispose", undefined, { type: "SCRAP", qty: 1, reason: "Scrap damaged piece", date }, admin)));
  assert.equal(await currentBalance(part.id, main.id, prisma), stockBeforeScrap);
  assert.equal((await prisma.vendorWorkOrder.findUniqueOrThrow({ where: { id: vwoId } })).status, "COMPLETED");

  // Close the linked vendor rework too; the jobcard gate includes it.
  const vendorReworkLine = await prisma.vendorWorkOrderLine.findFirstOrThrow({ where: { workOrderId: vendorReworkId } });
  rejected(await call(issueVendorWorkOrder(vendorReworkId, { warehouseId: main.id, date, lines: [{ workOrderLineId: vendorReworkLine.id, qty: 1 }] }, admin)), 422);
  const stockBeforeReworkReturn = await currentBalance(part.id, main.id, prisma);
  const vendorReworkDelivery = ok(await call(createVendorDelivery({ workOrderId: vendorReworkId, date, lines: [{ workOrderLineId: vendorReworkLine.id, qty: 1 }] }, vendorA)), 201);
  const reworkGrn = await prisma.gRN.findUniqueOrThrow({ where: { id: Number(vendorReworkDelivery.grnId) }, include: { lines: true } });
  ok(await call(runAction("grn", reworkGrn.id, "accept", undefined, { accepted: { [String(reworkGrn.lines[0].id)]: 1 } }, admin)));
  assert.equal((await prisma.vendorWorkOrder.findUniqueOrThrow({ where: { id: vendorReworkId } })).status, "COMPLETED");
  assert.equal(await currentBalance(part.id, main.id, prisma), stockBeforeReworkReturn + 1, "Only the reworked good piece enters stock");

  const vendorAList = await (await listVendorWorkOrders(vendorA)).json() as { partyId: number }[];
  const vendorBList = await (await listVendorWorkOrders(vendorB)).json() as { partyId: number }[];
  assert.ok(vendorAList.length >= 2);
  assert.ok(vendorAList.every((row) => row.partyId === supplierA.id));
  assert.equal(vendorBList.length, 0, "Vendor B must not see Supplier A work orders");

  // Legacy jobwork keeps its own tracking, but rejected returns never become
  // available stock and returned quantity cannot exceed the rejected subset.
  const legacyItem = await prisma.item.create({ data: { code: "LEGACY-JW", name: "Legacy jobwork item", type: "SEMI_FINISHED" } });
  const legacyDate = new Date("2026-12-17T09:00:00.000Z");
  const legacy = await prisma.jobworkChallan.create({
    data: {
      number: "JW-LEGACY-TEST", date: legacyDate, partyId: supplierA.id, warehouseId: main.id, status: "ISSUED",
      lines: { create: { itemId: legacyItem.id, qtySent: 10, rate: 0 } },
    },
    include: { lines: true },
  });
  await postMovement({ itemId: legacyItem.id, warehouseId: main.id, date: legacyDate, refType: "OPENING", qtyIn: 10 }, prisma);
  await postMovement({ itemId: legacyItem.id, warehouseId: main.id, date: legacyDate, refType: "JOBWORK_OUT", refId: legacy.id, refNo: legacy.number, qtyOut: 10 }, prisma);
  const legacyLine = legacy.lines[0];
  ok(await call(runAction("jobwork", legacy.id, "receive", undefined, {
    received: { [legacyLine.id]: 5 }, used: { [legacyLine.id]: 2 }, rejected: { [legacyLine.id]: 2 }, returned: { [legacyLine.id]: 1 },
    rejectLocation: { [legacyLine.id]: "QUARANTINE" }, autoNote: "no",
  }, admin)));
  assert.equal(await currentBalance(legacyItem.id, main.id, prisma), 5, "Only good legacy quantity enters available stock");
  assert.equal(await prisma.stockLedger.count({ where: { refType: "JOBWORK_IN", refId: legacy.id } }), 1, "Rejected return adds no stock ledger row");
  const legacyAfterFirst = await prisma.jobworkLine.findUniqueOrThrow({ where: { id: legacyLine.id } });
  assert.equal(Number(legacyAfterFirst.qtyReturned), 1);
  assert.equal(jobworkPendingQty(legacyAfterFirst), 1);
  rejected(await call(runAction("jobwork", legacy.id, "receive", undefined, { returned: { [legacyLine.id]: 2 }, autoNote: "no" }, admin)), 422);
  assert.equal(await currentBalance(legacyItem.id, main.id, prisma), 5);
  ok(await call(runAction("jobwork", legacy.id, "receive", undefined, { received: { [legacyLine.id]: 1 }, autoNote: "no" }, admin)));
  const legacyClosed = await prisma.jobworkLine.findUniqueOrThrow({ where: { id: legacyLine.id } });
  assert.equal(jobworkPendingQty(legacyClosed), 0);
  assert.equal((await prisma.jobworkChallan.findUniqueOrThrow({ where: { id: legacy.id } })).status, "RECEIVED");
  assert.equal(await currentBalance(legacyItem.id, main.id, prisma), 6);

  // Direct legacy jobwork receipt is blocked to prevent a second stock-in.
  const linkedJobwork = await prisma.jobworkChallan.findFirstOrThrow({ where: { vendorWorkOrderId: vwoId } });
  rejected(await call(runAction("jobwork", linkedJobwork.id, "receive", undefined, {}, admin)), 409);

  ok(await call(runAction("jobcards", jobcard.id, "complete", undefined, {}, admin)));
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: jobcard.id } })).status, "COMPLETED");

  // Two concurrent requests cannot claim the same return-delivery balance.
  const concurrentResult = ok(await call(createVendorWorkOrder({
    partyId: supplierA.id, departmentId: department.id, date,
    lines: [{ itemId: part.id, description: "Concurrent delivery cap", qtyOrdered: 12, rate: 0, gstRate: 0 }],
  }, admin)), 201);
  const concurrentId = Number(concurrentResult.id);
  const concurrentLine = await prisma.vendorWorkOrderLine.findFirstOrThrow({ where: { workOrderId: concurrentId } });
  ok(await call(issueVendorWorkOrder(concurrentId, { warehouseId: main.id, date, lines: [{ workOrderLineId: concurrentLine.id, qty: 12 }] }, admin)));
  const attempts = await Promise.all([8, 8].map((qty) => call(createVendorDelivery({
    workOrderId: concurrentId, date, lines: [{ workOrderLineId: concurrentLine.id, qty }],
  }, vendorA))));
  const succeeded = attempts.filter((result) => result.status === 201);
  const failed = attempts.filter((result) => result.status !== 201);
  assert.equal(succeeded.length, 1, JSON.stringify(attempts));
  assert.equal(failed.length, 1);
  assert.ok([409, 422].includes(failed[0].status), JSON.stringify(failed[0]));
  const concurrentDeliveries = await prisma.vendorDeliveryLine.findMany({ where: { workOrderLineId: concurrentLine.id, delivery: { direction: "FROM_VENDOR" } } });
  assert.equal(concurrentDeliveries.reduce((sum, line) => sum + Number(line.qty), 0), 8);
  ok(await call(createVendorDelivery({ workOrderId: concurrentId, date, lines: [{ workOrderLineId: concurrentLine.id, qty: 4 }] }, vendorA)), 201);

  // An all-rejected line-wise GRN is REJECTED, not a false accepted receipt.
  const allRejectedGrn = await prisma.gRN.findUniqueOrThrow({ where: { id: Number(succeeded[0].body.grnId) }, include: { lines: true } });
  const stockBeforeAllRejected = await currentBalance(part.id, main.id, prisma);
  const journalsBeforeAllRejected = await prisma.journalEntry.count();
  ok(await call(runAction("grn", allRejectedGrn.id, "accept", undefined, {
    accepted: { [String(allRejectedGrn.lines[0].id)]: 0 }, rejectionReasons: { [String(allRejectedGrn.lines[0].id)]: "Entire lot damaged" },
  }, admin)));
  assert.equal((await prisma.gRN.findUniqueOrThrow({ where: { id: allRejectedGrn.id } })).status, "REJECTED");
  assert.equal(await currentBalance(part.id, main.id, prisma), stockBeforeAllRejected);
  assert.equal(await prisma.journalEntry.count(), journalsBeforeAllRejected, "All-rejected GRN must not post accounting");
  assert.equal(await prisma.stockLedger.count({ where: { refType: "GRN", refId: allRejectedGrn.id } }), 0);

  // Used material is accounted once: it reduces return capacity and counts
  // toward closure, but never becomes good receipt or rejected return stock.
  const usedItem = await prisma.item.create({ data: { code: "USED-JW", name: "Used quantity item", type: "SEMI_FINISHED" } });
  await postMovement({ itemId: usedItem.id, warehouseId: main.id, date, refType: "OPENING", qtyIn: 10 }, prisma);
  const usedVwoResult = ok(await call(createVendorWorkOrder({
    partyId: supplierA.id, departmentId: department.id, date,
    lines: [{ itemId: usedItem.id, description: "Used quantity regression", qtyOrdered: 5, rate: 0, gstRate: 0 }],
  }, admin)), 201);
  const usedVwoId = Number(usedVwoResult.id);
  const usedVwoLine = await prisma.vendorWorkOrderLine.findFirstOrThrow({ where: { workOrderId: usedVwoId } });
  ok(await call(issueVendorWorkOrder(usedVwoId, { warehouseId: main.id, date, lines: [{ workOrderLineId: usedVwoLine.id, qty: 5 }] }, admin)));
  const usedJobworkLine = await prisma.jobworkLine.findFirstOrThrow({ where: { vendorWorkOrderLineId: usedVwoLine.id } });
  // Represents consumption already recorded on a migrated/linked challan.
  await prisma.jobworkLine.update({ where: { id: usedJobworkLine.id }, data: { qtyUsed: 2 } });
  const grnsBeforeUsedOverReturn = await prisma.gRN.count();
  rejected(await call(createVendorDelivery({
    workOrderId: usedVwoId, date, lines: [{ workOrderLineId: usedVwoLine.id, qty: 5 }],
  }, vendorA)), 422);
  assert.equal(await prisma.gRN.count(), grnsBeforeUsedOverReturn);
  const usedDelivery = ok(await call(createVendorDelivery({
    workOrderId: usedVwoId, date, lines: [{ workOrderLineId: usedVwoLine.id, qty: 3 }],
  }, vendorA)), 201);
  const usedGrn = await prisma.gRN.findUniqueOrThrow({ where: { id: Number(usedDelivery.grnId) }, include: { lines: true } });
  const stockBeforeUsedReceipt = await currentBalance(usedItem.id, main.id, prisma);
  ok(await call(runAction("grn", usedGrn.id, "accept", undefined, {
    accepted: { [String(usedGrn.lines[0].id)]: 3 },
  }, admin)));
  assert.equal(await currentBalance(usedItem.id, main.id, prisma), stockBeforeUsedReceipt + 3);
  const accountedUsedLine = await prisma.jobworkLine.findUniqueOrThrow({ where: { id: usedJobworkLine.id } });
  assert.equal(Number(accountedUsedLine.qtyUsed), 2);
  assert.equal(Number(accountedUsedLine.qtyReceived), 3);
  assert.equal(jobworkPendingQty(accountedUsedLine), 0);
  assert.equal((await prisma.vendorWorkOrder.findUniqueOrThrow({ where: { id: usedVwoId } })).status, "COMPLETED");

  const fkErrors = await prisma.$queryRawUnsafe<{ count: number }[]>("PRAGMA foreign_key_check");
  assert.equal(fkErrors.length, 0);
  } finally {
    await db.cleanup();
  }
}

it("recursive production, reviewed department work and vendor rejection flow preserve stock and scope", { timeout: 120_000 }, run);
