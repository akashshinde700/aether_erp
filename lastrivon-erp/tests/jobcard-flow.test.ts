import assert from "node:assert/strict";
import { it } from "node:test";
import type { NextRequest } from "next/server";
import { PDFDocument } from "pdf-lib";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";
import { formatPageRanges, pageChip, parsePageSpec } from "../src/components/pdf/pageRanges";
import { computeWorkProgress } from "../src/lib/checklist";
import { compareByStage, stageLabel } from "../src/lib/processStages";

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
function ok(result: CallResult): DynamicJson {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number, contains?: string): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "Expected a useful error message");
  if (contains) assert.match(String(result.body.error), new RegExp(contains, "i"));
}

it("page helpers parse, format and label page selections", () => {
  assert.deepEqual(parsePageSpec("1, 3-5, 8"), [1, 3, 4, 5, 8]);
  assert.deepEqual(parsePageSpec("2–3,2"), [2, 3]);
  assert.throws(() => parsePageSpec("0"));
  assert.throws(() => parsePageSpec("5-2"));
  assert.throws(() => parsePageSpec("4", 3));
  assert.equal(formatPageRanges([1, 2, 3, 5, 7, 8]), "1–3, 5, 7–8");
  assert.equal(pageChip(null), "All pages");
  assert.equal(pageChip([3]), "p. 3");
  assert.equal(pageChip([1, 2, 3, 9]), "pp. 1–3, 9");
  assert.equal(stageLabel("MACHINING"), "6. Machining");
  assert.ok(compareByStage({ stage: "CUTTING", sequence: 9, name: "b" }, { stage: "MACHINING", sequence: 1, name: "a" }) < 0);
  const base = { status: "IN_PROGRESS", workStatus: "IN_PROGRESS", checklist: null };
  assert.equal(computeWorkProgress({ ...base, operations: [{ status: "COMPLETED" }, { status: "SKIPPED" }] }, [{ status: "COMPLETED" }, { status: "IN_PROGRESS" }, { status: "CANCELLED" }]).percent, 67);
  assert.equal(computeWorkProgress({ ...base, status: "COMPLETED", operations: [] }).percent, 100);
  assert.equal(computeWorkProgress({ ...base, operations: [] }).basis, "status");
});

it("jobcard drawing flow: page validation, per-department locks, delegation, process tasks, QC-gated completion and revert", { timeout: 180_000 }, async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  const storedNames: string[] = [];
  const { saveUpload, removeStored, ensureAttachmentPageCount } = await import("../src/lib/attachments");
  try {
    // Application services only after the test client is installed.
    const { countPdfPages } = await import("../src/lib/pdfPageAccess");
    const { createDoc } = await import("../src/server/api/documents");
    const { runAction } = await import("../src/server/api/actions");
    const { createAssignment, createDepartmentTasks, addAssignmentNote } = await import("../src/server/api/assignments");
    const { operationTaskAction, createOperationFromProcess } = await import("../src/server/api/operationTasks");
    const { drawingAssignContext, uploadAttachments, listAttachments } = await import("../src/server/api/attachments");
    const { createProcess, updateProcess, loadProcesses } = await import("../src/server/api/processes");
    const { jobcardReadiness, revertJobcard, jobcardActivity } = await import("../src/server/api/ext/jobcards");

    const passwordHash = "not-used-by-service-tests";
    const mch = await prisma.department.create({ data: { code: "MCH", name: "Machining" } });
    const fab = await prisma.department.create({ data: { code: "FAB", name: "Fabrication" } });
    const closed = await prisma.department.create({ data: { code: "OLD", name: "Old shop", isActive: false } });
    const mk = (email: string, name: string, role: string, departmentId: number | null = null) =>
      prisma.user.create({ data: { email, name, role: role as SessionUser["role"], departmentId, passwordHash } });
    const rows = {
      admin: await mk("admin@t", "Admin", "ADMIN"),
      pe: await mk("pe@t", "Priya PE", "PROJECT_ENGINEER"),
      pe2: await mk("pe2@t", "Other PE", "PROJECT_ENGINEER"),
      dhM: await mk("dhm@t", "Suresh DH", "DEPARTMENT_HEAD", mch.id),
      dhF: await mk("dhf@t", "Farhan DH", "DEPARTMENT_HEAD", fab.id),
      opM1: await mk("opm1@t", "Ganesh Op", "OPERATOR", mch.id),
      opM2: await mk("opm2@t", "Kiran Op", "OPERATOR", mch.id),
      opF: await mk("opf@t", "Fabian Op", "OPERATOR", fab.id),
    };
    await prisma.department.update({ where: { id: mch.id }, data: { headUserId: rows.dhM.id } });
    await prisma.department.update({ where: { id: fab.id }, data: { headUserId: rows.dhF.id } });
    const as = (row: { id: number; email: string; name: string; role: string; departmentId: number | null }): SessionUser =>
      ({ id: row.id, email: row.email, name: row.name, role: row.role as SessionUser["role"], departmentId: row.departmentId, partyId: null });
    const admin = as(rows.admin), pe = as(rows.pe), pe2 = as(rows.pe2), dhM = as(rows.dhM), dhF = as(rows.dhF);
    const opM1 = as(rows.opM1), opM2 = as(rows.opM2), opF = as(rows.opF);

    // ── Process master ──
    const created = ok(await call(createProcess({ name: "CNC Turning", departmentId: mch.id, stage: "MACHINING", standardHours: 2.5, sequence: 10 }, admin)));
    assert.equal(created.process.code, "CNC-TURNING", "a blank code is generated from the name");
    assert.equal(created.process.requiresApproval, false);
    const turnId = Number(created.id);
    rejected(await call(createProcess({ code: "cnc-turning", name: "Duplicate" }, admin)), 409, "already exists");
    rejected(await call(createProcess({ code: "X1", name: "Bad stage", stage: "PAINTING" }, admin)), 422, "17 workflow stages");
    rejected(await call(createProcess({ code: "X2", name: "Closed dept", departmentId: closed.id }, admin)), 422, "active department");
    rejected(await call(createProcess({ code: "bad code!", name: "Bad code" }, admin)), 422);
    const insp = ok(await call(createProcess({ code: "MCH-INSP", name: "Final inspection", departmentId: mch.id, stage: "INSPECTION" }, admin)));
    assert.equal(insp.process.requiresApproval, true, "inspection steps default to DH approval");
    const weld = ok(await call(createProcess({ code: "WELD", name: "Welding", departmentId: fab.id, stage: "FABRICATION", standardHours: 3 }, admin)));
    const shared = ok(await call(createProcess({ code: "PACK", name: "Packing", stage: "PACKING" }, admin)));
    rejected(await call(updateProcess(turnId, { code: "" }, admin)), 422, "Code is required");
    ok(await call(updateProcess(turnId, { sequence: 5, description: "OD/ID turning" }, admin)));
    const mchList = await loadProcesses({ departmentId: mch.id, activeOnly: true });
    assert.deepEqual(mchList.map((row) => row.code).sort(), ["CNC-TURNING", "MCH-INSP", "PACK"], "department filter keeps shared processes");
    assert.ok(!mchList.some((row) => row.id === Number(weld.id)));
    void shared;

    // ── Jobcard create: operations routed through the master, optional BOM link ──
    const party = await prisma.party.create({ data: { code: "C-1", name: "Customer One", type: "CUSTOMER" } });
    const item = await prisma.item.create({ data: { code: "FG-1", name: "Valve body" } });
    const otherItem = await prisma.item.create({ data: { code: "FG-2", name: "Flange" } });
    const bom = await prisma.bom.create({ data: { code: "BOM-VB", name: "Valve body BOM", finishedItemId: item.id } });
    rejected(await call(createDoc("jobcards", {
      partyId: party.id, itemId: otherItem.id, itemDescription: "Wrong BOM", qtyOrdered: 2, bomId: bom.id, lines: [],
    }, admin)), 422, "different item");
    rejected(await call(createDoc("jobcards", {
      partyId: party.id, itemId: item.id, itemDescription: "Bad stage", qtyOrdered: 2, lines: [{ processName: "X", stage: "NOPE" }],
    }, admin)), 422, "workflow stage");
    const jcResult = ok(await call(createDoc("jobcards", {
      partyId: party.id, itemId: item.id, itemDescription: "Valve bodies", qtyOrdered: 2, projectEngineerId: pe.id, bomId: bom.id,
      lines: [{ processName: "", processId: turnId, machineName: "LT-20" }, { processName: "Legacy deburr", estimatedHours: 1 }],
    }, admin)));
    const jcId = Number(jcResult.id);
    const ops = await prisma.jobcardOperation.findMany({ where: { jobcardId: jcId }, orderBy: { sequence: "asc" } });
    assert.equal(ops[0].processName, "CNC Turning");
    assert.equal(ops[0].stage, "MACHINING");
    assert.equal(ops[0].departmentId, mch.id);
    assert.equal(Number(ops[0].estimatedHours), 2.5, "standard hours become the estimate");
    assert.equal(ops[1].processId, null);
    const bomNote = await prisma.jobcardNote.findFirstOrThrow({ where: { jobcardId: jcId, kind: "BOM" } });
    assert.match(bomNote.body, /^Planned from BOM BOM-VB — /);
    ok(await call(runAction("jobcards", jcId, "status", undefined, { status: "IN_PROGRESS" }, admin)));

    // ── A real 3-page drawing: page count backfill and page-range validation ──
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 3; i++) pdf.addPage([300, 300]);
    const pdfBytes = await pdf.save();
    assert.equal(await countPdfPages(pdfBytes), 3);
    assert.equal(await countPdfPages(new TextEncoder().encode("not a pdf")), null);
    const stored = await saveUpload("assembly.pdf", "application/pdf", pdfBytes);
    storedNames.push(stored.storedName);
    const drawing = await prisma.attachment.create({
      data: { refType: "JOBCARD", refId: jcId, category: "ASSEMBLY", filename: "assembly.pdf", storedName: stored.storedName, mimeType: "application/pdf", size: pdfBytes.length },
    });
    assert.equal(drawing.pageCount, null);
    rejected(await call(createAssignment({ attachmentId: drawing.id, assignedToId: dhM.id, departmentId: mch.id, pageNumbers: [2, 4] }, pe)), 422, "has 3 pages");
    assert.equal((await prisma.attachment.findUniqueOrThrow({ where: { id: drawing.id } })).pageCount, 3, "page count backfilled lazily");
    assert.equal(await ensureAttachmentPageCount({ id: drawing.id, mimeType: "application/pdf", storedName: stored.storedName, pageCount: 3 }, prisma), 3);

    // ── Per-department page locks and multi-department assignment ──
    rejected(await call(createAssignment({ attachmentId: drawing.id, assignedToId: opM1.id, pageNumbers: [1] }, pe)), 403, "Department Head");
    rejected(await call(createAssignment({ attachmentId: drawing.id, assignedToId: dhM.id, pageNumbers: [1] }, pe2)), 403);
    const rootM = ok(await call(createAssignment({ attachmentId: drawing.id, assignedToId: dhM.id, departmentId: mch.id, pageNumbers: [1, 2], priority: "HIGH" }, pe)));
    rejected(await call(createAssignment({ attachmentId: drawing.id, assignedToId: dhM.id, departmentId: mch.id, pageNumbers: [2, 3] }, pe)), 409, "Machining");
    const rootF = ok(await call(createAssignment({ attachmentId: drawing.id, assignedToId: dhF.id, departmentId: fab.id, pageNumbers: null }, pe)));
    const rootMId = Number(rootM.id);
    const rootFId = Number(rootF.id);
    const assignEvent = await prisma.assignmentEvent.findFirstOrThrow({ where: { assignmentId: rootMId, action: "ASSIGN" } });
    assert.match(assignEvent.remarks ?? "", /pp\. 1–2/);

    // Assign-dialog context per role
    const peCtx = ok(await call(drawingAssignContext(pe, drawing.id)));
    assert.equal(peCtx.mode, "assign");
    assert.equal(peCtx.attachment.pageCount, 3);
    assert.ok(peCtx.users.every((u: { role: string }) => u.role === "DEPARTMENT_HEAD"));
    assert.equal(peCtx.holds.length, 2);
    const dhCtx = ok(await call(drawingAssignContext(dhM, drawing.id)));
    assert.equal(dhCtx.mode, "delegate");
    assert.deepEqual(dhCtx.sources.map((s: { id: number }) => s.id), [rootMId]);
    assert.deepEqual(dhCtx.departments.map((d: { id: number }) => d.id), [mch.id]);
    assert.ok(dhCtx.holds.every((h: { departmentId: number }) => h.departmentId === mch.id), "a DH only sees own-department page locks");
    assert.ok(dhCtx.users.every((u: { departmentId: number; role: string }) => u.departmentId === mch.id && u.role !== "DEPARTMENT_HEAD"));
    assert.ok(ok(await call(drawingAssignContext(dhF, drawing.id))).mode === "delegate");
    assert.ok((await call(drawingAssignContext(pe2, drawing.id))).status >= 400, "non-owner PE without work cannot open the picker");

    // DH delegation inside the received pages only, no duplicate pages inside the department
    const childM1 = ok(await call(createAssignment({ attachmentId: drawing.id, parentAssignmentId: rootMId, assignedToId: opM1.id, departmentId: mch.id, pageNumbers: [1] }, dhM)));
    rejected(await call(createAssignment({ attachmentId: drawing.id, parentAssignmentId: rootMId, assignedToId: opM2.id, pageNumbers: [1] }, dhM)), 409, "Ganesh Op");
    rejected(await call(createAssignment({ attachmentId: drawing.id, parentAssignmentId: rootMId, assignedToId: opM2.id, pageNumbers: [3] }, dhM)), 422, "covers pages 1–2");
    rejected(await call(createAssignment({ attachmentId: drawing.id, parentAssignmentId: rootMId, assignedToId: opF.id, pageNumbers: [2] }, dhM)), 403, "within your department");
    const childM2 = ok(await call(createDepartmentTasks({ parentAssignmentId: rootMId, operatorIds: [opM2.id], pageNumbers: [2] }, dhM)));
    // Fabrication may delegate page 1 although Machining's operator holds it.
    const childF = ok(await call(createDepartmentTasks({ parentAssignmentId: rootFId, operatorIds: [opF.id], pageNumbers: [1, 2, 3] }, dhF)));
    const childM1Id = Number(childM1.id);
    const childM2Id = Number(childM2.ids[0]);
    const childFId = Number(childF.ids[0]);

    // ── Notes and output files on an assignment ──
    ok(await call(addAssignmentNote(opM1, childM1Id, { note: "Bar stock received, starting tomorrow" })));
    assert.equal(await prisma.assignmentEvent.count({ where: { assignmentId: childM1Id, action: "NOTE" } }), 1);
    rejected(await call(addAssignmentNote(opF, childM1Id, { note: "Not my task" })), 403);
    assert.ok((await call(addAssignmentNote(opM1, childM1Id, { note: "  " }))).status >= 400);

    ok(await call(runAction("assignments", childM1Id, "start", undefined, {}, opM1)));
    const outputFile = new File([new Uint8Array(pdfBytes)], "inspection-report.pdf", { type: "application/pdf" });
    const uploadReq = (file: File) => {
      const form = new FormData();
      form.set("category", "GENERAL");
      form.append("files", file);
      return { headers: new Headers({ "content-length": String(file.size + 400) }), formData: async () => form } as unknown as NextRequest;
    };
    rejected(await call(uploadAttachments(uploadReq(outputFile), opM2, "ASSIGNMENT", childM1Id)), 403);
    rejected(await call(uploadAttachments(uploadReq(outputFile), dhM, "ASSIGNMENT", childM1Id)), 403, "Only the assignee");
    ok(await call(uploadAttachments(uploadReq(outputFile), opM1, "ASSIGNMENT", childM1Id)));
    const output = await prisma.attachment.findFirstOrThrow({ where: { refType: "ASSIGNMENT", refId: childM1Id } });
    storedNames.push(output.storedName);
    assert.equal(output.pageCount, 3, "page count stored on upload");
    assert.equal(ok(await call(listAttachments(dhM, "ASSIGNMENT", childM1Id))).length, 1, "the delegating DH can read the output");
    assert.equal(ok(await call(listAttachments(pe, "ASSIGNMENT", childM1Id))).length, 1, "the jobcard's PE can read the output");
    rejected(await call(listAttachments(opF, "ASSIGNMENT", childM1Id)), 403);

    // Operator submits, DH approves; DH submits up to PE, PE approves.
    ok(await call(runAction("assignments", childM1Id, "complete", undefined, { completionRemarks: "Page 1 done" }, opM1)));
    ok(await call(runAction("assignments", childM1Id, "approve", undefined, { remarks: "OK" }, dhM)));
    ok(await call(runAction("assignments", childM2Id, "start", undefined, {}, opM2)));
    ok(await call(runAction("assignments", childM2Id, "complete", undefined, { completionRemarks: "Page 2 done" }, opM2)));
    rejected(await call(runAction("assignments", childM2Id, "approve", undefined, {}, pe)), 403);
    ok(await call(runAction("assignments", childM2Id, "approve", undefined, {}, dhM)));
    // Delegating already moved the DH's own assignment to IN_PROGRESS.
    assert.equal((await prisma.assignment.findUniqueOrThrow({ where: { id: rootMId } })).status, "IN_PROGRESS");
    ok(await call(runAction("assignments", rootMId, "complete", undefined, { completionRemarks: "Machining pages done" }, dhM)));
    ok(await call(runAction("assignments", rootMId, "approve", undefined, {}, pe)));

    // ── Department tasks from the process master ──
    rejected(await call(createOperationFromProcess(jcId, { processId: Number(weld.id), userIds: [opM1.id] }, dhM)), 403, "another department");
    rejected(await call(createOperationFromProcess(jcId, { processId: turnId, userIds: [opF.id] }, dhM)), 422);
    const fast = ok(await call(createOperationFromProcess(jcId, { processId: turnId, userIds: [opM1.id], instructions: "Second setup" }, dhM)));
    const fastTask = await prisma.jobcardOperationAssignee.findFirstOrThrow({ where: { operationId: Number(fast.operationId), userId: opM1.id } });
    ok(await call(operationTaskAction(opM1, fastTask.id, "start", {})));
    const fastSubmit = ok(await call(operationTaskAction(opM1, fastTask.id, "submit", { remarks: "Done" })));
    assert.equal(fastSubmit.status, "COMPLETED", "a process without approval completes on submit");
    const gated = ok(await call(createOperationFromProcess(jcId, { processId: Number(insp.id), userIds: [opM2.id] }, dhM)));
    const gatedTask = await prisma.jobcardOperationAssignee.findFirstOrThrow({ where: { operationId: Number(gated.operationId) } });
    ok(await call(operationTaskAction(opM2, gatedTask.id, "start", {})));
    ok(await call(operationTaskAction(opM2, gatedTask.id, "submit", { remarks: "Measured OK" })));
    assert.equal((await prisma.jobcardOperationAssignee.findUniqueOrThrow({ where: { id: gatedTask.id } })).status, "SUBMITTED");
    ok(await call(operationTaskAction(dhM, gatedTask.id, "approve", {})));

    // ── Completion readiness, QC gate and completedAt/By ──
    let readiness = await jobcardReadiness(prisma, jcId);
    const blocking = (key: string) => readiness.items.find((row) => row.key === key)!;
    assert.equal(readiness.ready, false);
    assert.equal(blocking("quantity").ok, false);
    assert.equal(blocking("assignments").ok, false, "Fabrication is still working");
    rejected(await call(runAction("jobcards", jcId, "complete", undefined, {}, admin)), 409, "Good quantity pending");

    await prisma.jobcard.update({ where: { id: jcId }, data: { qtyProduced: 2 } });
    await prisma.jobcardOperation.updateMany({ where: { jobcardId: jcId, status: { not: "COMPLETED" } }, data: { status: "COMPLETED" } });
    rejected(await call(runAction("jobcards", jcId, "complete", undefined, {}, admin)), 400, "Fabrication");
    ok(await call(runAction("assignments", childFId, "start", undefined, {}, opF)));
    ok(await call(runAction("assignments", childFId, "complete", undefined, { completionRemarks: "Welded" }, opF)));
    ok(await call(runAction("assignments", childFId, "approve", undefined, {}, dhF)));
    ok(await call(runAction("assignments", rootFId, "complete", undefined, { completionRemarks: "Fab done" }, dhF)));
    ok(await call(runAction("assignments", rootFId, "approve", undefined, {}, pe)));

    const qc = (number: string, result: "PENDING" | "PASS" | "FAIL", day: number) =>
      prisma.qualityCheck.create({ data: { number, date: new Date(Date.UTC(2026, 11, day)), refType: "JOBCARD", refNo: "JC", jobcardId: jcId, result } });
    await qc("QC-1", "PENDING", 10);
    readiness = await jobcardReadiness(prisma, jcId);
    assert.equal(blocking("quality").ok, false);
    assert.match(blocking("quality").detail, /pending/);
    await prisma.qualityCheck.update({ where: { number: "QC-1" }, data: { result: "FAIL" } });
    rejected(await call(runAction("jobcards", jcId, "complete", undefined, {}, admin)), 409, "failed");
    await qc("QC-2", "PASS", 12);
    await prisma.item.update({ where: { id: item.id }, data: { qcRequired: true } });
    readiness = await jobcardReadiness(prisma, jcId);
    assert.equal(readiness.ready, true, JSON.stringify(readiness.items.filter((row) => !row.ok)));

    rejected(await call(runAction("jobcards", jcId, "complete", undefined, {}, opM1)), 403);
    ok(await call(runAction("jobcards", jcId, "complete", undefined, {}, admin)));
    const completedCard = await prisma.jobcard.findUniqueOrThrow({ where: { id: jcId } });
    assert.equal(completedCard.status, "COMPLETED");
    assert.ok(completedCard.completedAt);
    assert.equal(completedCard.completedById, admin.id);
    assert.ok(await prisma.notification.count({ where: { userId: pe.id, title: { contains: "completed" } } }) >= 1, "the PE hears about completion");
    rejected(await call(createAssignment({ attachmentId: drawing.id, assignedToId: dhM.id, departmentId: mch.id, pageNumbers: [3] }, pe)), 409, "Revert");
    rejected(await call(uploadAttachments(uploadReq(outputFile), opM1, "ASSIGNMENT", childM1Id)), 403);

    // ── Revert with a mandatory reason ──
    rejected(await call(revertJobcard(pe, jcId, { reason: "Customer complaint" })), 403);
    rejected(await call(revertJobcard(admin, jcId, { reason: "no" })), 422);
    rejected(await call(revertJobcard(admin, jcId, { reason: "Leak found", targetStatus: "DRAFT" })), 422);
    rejected(await call(runAction("jobcards", jcId, "status", undefined, { status: "IN_PROGRESS" }, admin)), 422);
    const reverted = ok(await call(revertJobcard(admin, jcId, { reason: "Leak found on two bodies", reopenDepartmentIds: [mch.id] })));
    assert.equal(reverted.status, "IN_PROGRESS");
    const reopenedCard = await prisma.jobcard.findUniqueOrThrow({ where: { id: jcId } });
    assert.equal(reopenedCard.status, "IN_PROGRESS");
    assert.equal(reopenedCard.completedAt, null);
    assert.equal(reopenedCard.completedById, null);
    assert.equal((await prisma.assignment.findUniqueOrThrow({ where: { id: rootMId } })).status, "REOPENED");
    assert.equal((await prisma.assignment.findUniqueOrThrow({ where: { id: rootFId } })).status, "COMPLETED");
    const revertNote = await prisma.jobcardNote.findFirstOrThrow({ where: { jobcardId: jcId, kind: "REVERT" } });
    assert.match(revertNote.body, /Leak found/);
    assert.ok(await prisma.notification.count({ where: { userId: dhM.id, title: { contains: "reverted" } } }) >= 1, "department heads hear about the revert");
    rejected(await call(revertJobcard(admin, jcId, { reason: "Second revert" })), 409);

    // ── Activity timeline scoping ──
    const all = await jobcardActivity(admin, jcId);
    assert.ok(all.some((row) => row.type === "audit" && row.action === "COMPLETE"));
    assert.ok(all.some((row) => row.type === "note" && row.action === "REVERT"));
    assert.ok(all.some((row) => row.type === "assignment" && row.action === "NOTE"));
    assert.ok(all.some((row) => row.type === "task" && row.status === "COMPLETED"));
    for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].at >= all[i].at, "newest first");
    const fabView = await jobcardActivity(dhF, jcId, "assignment");
    assert.ok(fabView.length > 0 && fabView.every((row) => row.title.includes("Fabrication")), "a DH sees only own-department drawing events");
    const fabTasks = await jobcardActivity(dhF, jcId, "task");
    assert.equal(fabTasks.length, 0, "Machining task events stay hidden from Fabrication");
  } finally {
    for (const name of storedNames) await removeStored(name).catch(() => {});
    await db.cleanup();
  }
});
