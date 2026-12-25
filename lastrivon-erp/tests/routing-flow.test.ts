import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// Service results have different JSON shapes per endpoint.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DynamicJson = any;
type CallResult = { status: number; body: DynamicJson };

/** Run a service call; domain errors (HttpError, or a thrown Response from scoping) become { status, body }. */
async function call(promise: Promise<Response | unknown>): Promise<CallResult> {
  try {
    const value = await promise;
    if (value instanceof Response) return { status: value.status, body: await value.json() };
    return { status: 200, body: value };
  } catch (error) {
    if (error instanceof Response) return { status: error.status, body: await error.json() };
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult): DynamicJson {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function fails(result: CallResult, status: number, message: RegExp): DynamicJson {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.match(String(result.body.error), message);
  return result.body;
}

const DAY = 86_400_000;
const D = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

async function run() {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const {
      createWorkCenter, updateWorkCenter, setWorkCenterMachines, deleteWorkCenter, loadWorkCenters, loadWorkCenter,
      saveRouting, loadRouting, loadRoutingSummaries, copyRouting,
      previewApplyRouting, applyRouting, planJobcardOperations, loadCapacity,
    } = await import("../src/server/api/routing");
    const { routingExt } = await import("../src/server/api/ext/routing");
    const { authorizeRoute } = await import("../src/server/api/rbac");
    const { businessDay, todayISO } = await import("../src/lib/format");
    const { NextRequest } = await import("next/server");

    /* ── master data ── */
    const mch = await prisma.department.create({ data: { code: "MCH", name: "Machining" } });
    const fab = await prisma.department.create({ data: { code: "FAB", name: "Fabrication" } });
    const oldDept = await prisma.department.create({ data: { code: "OLD", name: "Closed shop", isActive: false } });
    const passwordHash = "not-used-by-service-tests";
    const mkUser = async (email: string, role: SessionUser["role"], departmentId: number | null = null): Promise<SessionUser> => {
      const row = await prisma.user.create({ data: { email, name: email.split("@")[0], role, passwordHash, departmentId } });
      return { id: row.id, email: row.email, name: row.name, role, departmentId };
    };
    const admin = await mkUser("admin@test", "ADMIN");
    const manager = await mkUser("manager@test", "MANAGER");
    const staff = await mkUser("staff@test", "STAFF");
    const pe = await mkUser("pe@test", "PROJECT_ENGINEER");
    const pe2 = await mkUser("pe2@test", "PROJECT_ENGINEER");
    const dh = await mkUser("dh@test", "DEPARTMENT_HEAD", mch.id);
    const operator = await mkUser("op@test", "OPERATOR");
    const vendorUser: SessionUser = { id: 999_001, email: "vendor@test", name: "Vendor", role: "VENDOR" };

    const m1 = await prisma.machine.create({ data: { code: "M1", name: "Lathe one", departmentId: mch.id } });
    const m2 = await prisma.machine.create({ data: { code: "M2", name: "Lathe two", departmentId: mch.id } });
    const m3 = await prisma.machine.create({ data: { code: "M3", name: "Old press", status: "RETIRED" } });
    const pcs = await prisma.uom.create({ data: { code: "PCS", name: "Pieces" } });
    const mkItem = (code: string, type: "FINISHED" | "SEMI_FINISHED" | "RAW_MATERIAL", extra: Record<string, unknown> = {}) =>
      prisma.item.create({ data: { code, name: `${code} name`, type, uomId: pcs.id, ...extra } });
    const fg1 = await mkItem("FG-1", "FINISHED", { reorderQty: 10 });
    const fg2 = await mkItem("FG-2", "FINISHED");
    const sf1 = await mkItem("SF-1", "SEMI_FINISHED");
    const rm1 = await mkItem("RM-1", "RAW_MATERIAL");
    const turn = await prisma.process.create({ data: { code: "TURN", name: "Turning", departmentId: mch.id, stage: "MACHINING" } });
    const insp = await prisma.process.create({ data: { code: "INSP", name: "Final inspection", departmentId: mch.id, stage: "INSPECTION", requiresApproval: true } });
    const oldProcess = await prisma.process.create({ data: { code: "OLDP", name: "Old process", isActive: false } });
    const sup = await prisma.party.create({ data: { code: "S-1", name: "Heat Treaters Pvt", type: "SUPPLIER" } });
    const cust = await prisma.party.create({ data: { code: "C-1", name: "Customer One", type: "CUSTOMER" } });
    const supOff = await prisma.party.create({ data: { code: "S-2", name: "Closed Supplier", type: "SUPPLIER", isActive: false } });
    const bom1 = await prisma.bom.create({ data: { code: "BOM-FG1", name: "FG-1 build", finishedItemId: fg1.id } });
    const bomOther = await prisma.bom.create({ data: { code: "BOM-FG2", name: "FG-2 build", finishedItemId: fg2.id } });

    const today = businessDay();
    const inDays = (n: number) => new Date(today.getTime() + n * DAY);
    let jcSeq = 0;
    const mkJobcard = (data: Record<string, unknown>) => {
      jcSeq += 1;
      return prisma.jobcard.create({
        data: { number: `JC-T-${String(jcSeq).padStart(3, "0")}`, date: today, itemDescription: "Test job", qtyOrdered: 1, ...data },
      });
    };
    const opsOf = (jobcardId: number) => prisma.jobcardOperation.findMany({ where: { jobcardId }, orderBy: [{ sequence: "asc" }, { id: "asc" }] });
    const lastAudit = (entity: string, entityId: number) =>
      prisma.auditLog.findFirst({ where: { entity, entityId }, orderBy: { id: "desc" } });

    /* ── work centers: validation, create, duplicate code, machines ── */
    fails(await call(createWorkCenter({ name: "No code" }, admin)), 422, /work center code/);
    fails(await call(createWorkCenter({ code: "BAD CODE!", name: "x" }, admin)), 422, /Code may use/);
    fails(await call(createWorkCenter({ code: "WC-X" }, admin)), 422, /name/);
    fails(await call(createWorkCenter({ code: "WC-X", name: "x", capacityHoursPerDay: 25 }, admin)), 400, /Capacity hours per day must be between 0 and 24/);
    fails(await call(createWorkCenter({ code: "WC-X", name: "x", efficiencyPct: 0 }, admin)), 400, /Efficiency % must be between 1 and 200/);
    fails(await call(createWorkCenter({ code: "WC-X", name: "x", parallelStations: 1.5 }, admin)), 400, /Parallel stations must be a whole number/);
    fails(await call(createWorkCenter({ code: "WC-X", name: "x", kind: "ROBOT" }, admin)), 400, /Kind/);
    fails(await call(createWorkCenter({ code: "WC-X", name: "x", departmentId: oldDept.id }, admin)), 422, /inactive/);
    fails(await call(createWorkCenter({ code: "WC-X", name: "x", machineIds: [m3.id] }, admin)), 422, /retired/);
    assert.equal(await prisma.workCenter.count({ where: { code: "WC-X" } }), 0, "a failed machine assignment rolls the create back");

    const created = await call(createWorkCenter({
      code: " wc-a ", name: "Turning cell", departmentId: mch.id, kind: "MACHINE",
      capacityHoursPerDay: 8, efficiencyPct: 85, costPerHour: 600, parallelStations: 2, machineIds: [m1.id],
    }, admin));
    assert.equal(created.status, 201);
    const wcA = await prisma.workCenter.findUniqueOrThrow({ where: { id: created.body.id } });
    assert.equal(wcA.code, "WC-A");
    assert.equal((await prisma.machine.findUniqueOrThrow({ where: { id: m1.id } })).workCenterId, wcA.id);
    assert.equal((await lastAudit("WorkCenter", wcA.id))?.action, "CREATE");
    fails(await call(createWorkCenter({ code: "WC-A", name: "Duplicate" }, admin)), 409, /already used/);

    const bRes = ok(await call(createWorkCenter({ code: "WC-B", name: "Inspection room", kind: "LABOUR", costPerHour: 450, machineIds: [m1.id] }, admin)));
    const wcB = await prisma.workCenter.findUniqueOrThrow({ where: { id: bRes.id } });
    assert.match(bRes.warnings.join(" "), /Machine M1 moved from work center WC-A/);
    assert.equal((await prisma.machine.findUniqueOrThrow({ where: { id: m1.id } })).workCenterId, wcB.id);

    ok(await call(updateWorkCenter(wcA.id, { costPerHour: 900 }, manager)));
    assert.equal(Number((await prisma.workCenter.findUniqueOrThrow({ where: { id: wcA.id } })).costPerHour), 900);
    assert.equal((await lastAudit("WorkCenter", wcA.id))?.action, "UPDATE");
    fails(await call(updateWorkCenter(wcA.id, { name: "" }, manager)), 422, /cannot be empty/);
    fails(await call(updateWorkCenter(wcA.id, { code: "wc-b" }, manager)), 409, /already used/);
    fails(await call(updateWorkCenter(999_999, { name: "x" }, manager)), 404, /not found/);

    ok(await call(setWorkCenterMachines(wcA.id, { machineIds: [m2.id] }, admin)));
    ok(await call(setWorkCenterMachines(wcB.id, { machineIds: [] }, admin)));
    assert.equal((await prisma.machine.findUniqueOrThrow({ where: { id: m1.id } })).workCenterId, null, "dropped machines are released");
    assert.equal((await prisma.machine.findUniqueOrThrow({ where: { id: m2.id } })).workCenterId, wcA.id);
    assert.equal((await lastAudit("WorkCenter", wcA.id))?.action, "ASSIGN_MACHINES");
    fails(await call(setWorkCenterMachines(wcA.id, {}, admin)), 400, /machineIds/);
    fails(await call(setWorkCenterMachines(wcA.id, { machineIds: [m2.id, m2.id] }, admin)), 400, /distinct/);

    const listed = await loadWorkCenters();
    const rowA = listed.find((r) => r.id === wcA.id)!;
    assert.equal(rowA.dailyCapacityHours, 13.6, "8 h × 2 stations × 85 %");
    assert.deepEqual(rowA.machines.map((m) => m.code), ["M2"]);
    assert.equal(rowA.departmentName, "Machining");

    /* ── routings: validation, save, standard time and cost ── */
    const op = (extra: Record<string, unknown>) => ({ sequence: 10, operationName: "Step", ...extra });
    fails(await call(saveRouting(fg1.id, { operations: [{ sequence: 10 }] }, admin)), 422, /Operation 1: enter an operation name or choose a process/);
    fails(await call(saveRouting(fg1.id, { operations: [op({}), op({ operationName: "Other" })] }, admin)), 422, /Sequence 10 is used by operations 1 and 2/);
    fails(await call(saveRouting(fg1.id, { operations: [op({ processId: oldProcess.id })] }, admin)), 422, /process OLDP is inactive/);
    fails(await call(saveRouting(fg1.id, { operations: [op({ isOutsourced: true, vendorId: cust.id })] }, admin)), 422, /is a customer/);
    fails(await call(saveRouting(fg1.id, { operations: [op({ isOutsourced: true, vendorId: supOff.id })] }, admin)), 422, /inactive/);
    fails(await call(saveRouting(fg1.id, { operations: [op({ setupMinutes: -1 })] }, admin)), 400, /Operation 1: Setup minutes must be between 0 and 100000/);
    fails(await call(saveRouting(fg1.id, { operations: [op({ sequence: 0 })] }, admin)), 400, /Sequence must be a whole number/);
    fails(await call(saveRouting(rm1.id, { operations: [op({})] }, admin)), 422, /routings are for finished goods and sub-assemblies/);
    fails(await call(saveRouting(fg1.id, { bomId: bomOther.id, operations: [op({})] }, admin)), 422, /BOM BOM-FG2 is for a different item/);
    fails(await call(saveRouting(fg1.id, { operations: Array.from({ length: 101 }, (_, i) => op({ sequence: i + 1 })) }, admin)), 400, /at most 100/);
    fails(await call(saveRouting(999_999, { operations: [op({})] }, admin)), 404, /Item not found/);

    const saved = ok(await call(saveRouting(fg1.id, {
      operations: [
        { sequence: 20, processId: insp.id, workCenterId: wcB.id, setupMinutes: 10, runMinutesPerUnit: 2, inspectionRequired: true },
        { sequence: 10, operationName: "Turning", workCenterId: wcA.id, processId: turn.id, setupMinutes: 30, runMinutesPerUnit: 6 },
        { sequence: 30, operationName: "Heat treatment", isOutsourced: true, vendorId: sup.id, outsourceRate: 85, runMinutesPerUnit: 12, queueMinutes: 480, instructions: "Harden to 30 HRC" },
      ],
    }, admin)));
    assert.equal(saved.created, 3);
    assert.equal((await lastAudit("Routing", fg1.id))?.action, "SAVE");

    const route = (await loadRouting(fg1.id))!;
    assert.equal(route.batchQty, 10, "standard batch = item reorder quantity");
    assert.deepEqual(route.operations.map((o) => [o.sequence, o.operationName]), [[10, "Turning"], [20, "Final inspection"], [30, "Heat treatment"]]);
    // (30/10 + 6) min × ₹900/h = ₹135; (10/10 + 2) min × ₹450/h = ₹22.50; job-work ₹85
    assert.deepEqual(route.operations.map((o) => o.standard.costPerUnit), [135, 22.5, 85]);
    assert.equal(route.standard.costPerUnit, 242.5);
    assert.equal(route.standard.minutesPerUnit, 24);
    assert.equal(route.operations[2].vendor?.name, "Heat Treaters Pvt");
    const single = (await loadRouting(fg1.id, { batchQty: 1 }))!;
    assert.equal(single.standard.costPerUnit, 540 + 90 + 85, "a batch of one carries the whole setup");

    const summaries = await loadRoutingSummaries();
    const sFg1 = summaries.find((s) => s.itemId === fg1.id)!;
    assert.equal(sFg1.hasRouting, true);
    assert.equal(sFg1.ops, 3);
    assert.equal(sFg1.costPerUnit, 242.5);
    assert.equal(sFg1.workCenters, "WC-A, WC-B");
    assert.equal(summaries.find((s) => s.itemId === fg2.id)?.hasRouting, false);
    assert.equal(summaries.some((s) => s.itemId === rm1.id), false, "raw materials are not listed");

    /* ── apply routing: preview, permissions, create operations ── */
    const jc1 = await mkJobcard({ itemId: fg1.id, qtyOrdered: 20, status: "DRAFT", projectEngineerId: pe.id, startDate: today, endDate: inDays(30) });
    const manualA = await prisma.jobcardOperation.create({ data: { jobcardId: jc1.id, sequence: 1, processName: "Manual A" } });
    await prisma.jobcardOperation.create({ data: { jobcardId: jc1.id, sequence: 2, processName: "Manual B" } });
    await prisma.jobcardOperationAssignee.create({ data: { operationId: manualA.id, userId: operator.id } });

    const preview = ok(await call(previewApplyRouting(jc1.id, {}, admin)));
    assert.equal(preview.canApply, true, JSON.stringify(preview.blockers));
    assert.deepEqual(preview.operations.map((o: DynamicJson) => o.estimatedHours), [2.5, 0.833, 4], "(setup + run × 20) / 60");
    assert.deepEqual(preview.operations.map((o: DynamicJson) => o.departmentId), [mch.id, mch.id, null], "work-center department, else the process department");
    assert.equal(preview.totalHours, 7.333);
    assert.equal(preview.existing.removable, 2);
    assert.equal(preview.existing.tasksRemoved, 1);
    assert.ok(preview.plannedStart >= todayISO(), "never planned before today");
    assert.ok(preview.plannedFinish >= preview.plannedStart);
    assert.equal((await opsOf(jc1.id)).length, 2, "the preview writes nothing");

    fails(await call(previewApplyRouting(jc1.id, {}, operator)), 403, /not assigned/);
    fails(await call(applyRouting(jc1.id, {}, pe2)), 403, /not assigned/);
    fails(await call(applyRouting(jc1.id, {}, dh)), 403, /drawing assignment/);
    fails(await call(applyRouting(jc1.id, {}, operator)), 403, /cannot change jobcard operations/);
    fails(await call(applyRouting(jc1.id, { mode: "merge" }, pe)), 400, /Mode/);
    fails(await call(applyRouting(999_999, {}, admin)), 404, /Jobcard not found/);

    const applied = ok(await call(applyRouting(jc1.id, {}, pe)));
    assert.equal(applied.created, 3);
    assert.equal(applied.removed, 2);
    assert.equal(applied.tasksRemoved, 1);
    const jc1Ops = await opsOf(jc1.id);
    assert.deepEqual(jc1Ops.map((o) => o.sequence), [10, 20, 30]);
    assert.deepEqual(jc1Ops.map((o) => o.processName), ["Turning", "Final inspection", "Heat treatment"]);
    assert.deepEqual(jc1Ops.map((o) => Number(o.estimatedHours)), [2.5, 0.833, 4]);
    assert.deepEqual(jc1Ops.map((o) => o.workCenterId), [wcA.id, wcB.id, null]);
    assert.deepEqual(jc1Ops.map((o) => o.departmentId), [mch.id, mch.id, null]);
    assert.deepEqual(jc1Ops.map((o) => o.processId), [turn.id, insp.id, null]);
    assert.deepEqual(jc1Ops.map((o) => o.stage), ["MACHINING", "INSPECTION", null]);
    assert.deepEqual(jc1Ops.map((o) => o.requiresApproval), [false, true, false]);
    assert.deepEqual(jc1Ops.map((o) => o.routingOperationId), route.operations.map((o) => o.id));
    assert.equal(jc1Ops[0].machineName, "Lathe two", "the work center's only active machine");
    assert.match(jc1Ops[2].instructions ?? "", /Harden to 30 HRC/);
    assert.match(jc1Ops[2].instructions ?? "", /Outsourced to Heat Treaters Pvt/);
    assert.match(jc1Ops[1].instructions ?? "", /Inspection required/);
    assert.ok(jc1Ops.every((o) => o.status === "NOT_STARTED" && o.plannedStart && o.plannedEnd));
    assert.ok(jc1Ops[0].plannedStart!.getTime() >= today.getTime());
    assert.ok(jc1Ops[2].plannedStart!.getTime() >= jc1Ops[0].plannedStart!.getTime(), "steps follow each other");
    assert.equal(await prisma.jobcardOperationAssignee.count({ where: { operationId: manualA.id } }), 0, "unstarted task rows go with the replaced operation");
    assert.equal((await lastAudit("Jobcard", jc1.id))?.action, "APPLY_ROUTING");
    const note = await prisma.jobcardNote.findFirstOrThrow({ where: { jobcardId: jc1.id, kind: "ROUTING" } });
    assert.match(note.body, /set from the routing of FG-1: 3 step\(s\), 7\.333 h estimated for 20 unit\(s\); replaced 2 unstarted operation\(s\)/);
    assert.equal(note.authorId, pe.id);

    fails(await call(applyRouting(jc1.id, { mode: "append" }, pe)), 409, /already on the jobcard/);

    // Guard: nothing may have started.
    await prisma.jobcardOperation.update({ where: { id: jc1Ops[0].id }, data: { status: "IN_PROGRESS", startedAt: new Date() } });
    fails(await call(applyRouting(jc1.id, {}, pe)), 409, /Work is already recorded on this jobcard \(10 Turning: in progress\)/);
    const blocked = ok(await call(previewApplyRouting(jc1.id, {}, pe)));
    assert.equal(blocked.canApply, false);
    assert.equal(blocked.blockers[0].status, 409);
    await prisma.jobcardOperation.update({ where: { id: jc1Ops[0].id }, data: { status: "NOT_STARTED", startedAt: null, actualHours: 1 } });
    fails(await call(applyRouting(jc1.id, {}, pe)), 409, /actual hours booked/);
    await prisma.jobcardOperation.update({ where: { id: jc1Ops[0].id }, data: { actualHours: null } });
    assert.equal((await opsOf(jc1.id)).length, 3, "refused applies change nothing");

    const jc2 = await mkJobcard({ itemId: fg1.id, qtyOrdered: 5, status: "IN_PROGRESS", projectEngineerId: pe.id });
    const jc2Op = await prisma.jobcardOperation.create({ data: { jobcardId: jc2.id, sequence: 1, processName: "Manual" } });
    await prisma.jobcardOperationAssignee.create({ data: { operationId: jc2Op.id, userId: operator.id, status: "SUBMITTED" } });
    fails(await call(applyRouting(jc2.id, {}, pe)), 409, /operator task under way/);
    const jc3 = await mkJobcard({ itemId: fg1.id, status: "COMPLETED", projectEngineerId: pe.id });
    fails(await call(applyRouting(jc3.id, {}, admin)), 409, /is completed/);
    const jc4 = await mkJobcard({ status: "DRAFT" });
    fails(await call(applyRouting(jc4.id, {}, admin)), 422, /no item/);
    const jc5 = await mkJobcard({ itemId: fg2.id, status: "DRAFT" });
    fails(await call(applyRouting(jc5.id, {}, admin)), 422, /FG-2 has no routing yet/);

    // Inactive work center: warned on deactivation, refused in routing saves and applies.
    const deactivated = ok(await call(updateWorkCenter(wcB.id, { isActive: false }, admin)));
    assert.match(deactivated.warnings.join(" "), /routing operation\(s\) use this work center/);
    assert.match(deactivated.warnings.join(" "), /open jobcard operation\(s\)/);
    assert.equal((await lastAudit("WorkCenter", wcB.id))?.action, "DEACTIVATE");
    const jc6 = await mkJobcard({ itemId: fg1.id, status: "DRAFT", projectEngineerId: pe.id });
    fails(await call(applyRouting(jc6.id, {}, pe)), 422, /inactive work center WC-B/);
    fails(await call(saveRouting(fg2.id, { operations: [op({ workCenterId: wcB.id })] }, admin)), 422, /work center WC-B is inactive/);
    ok(await call(updateWorkCenter(wcB.id, { isActive: true }, admin)));

    // BOM-specific route: detected from the jobcard's production batch or its "Planned from BOM" note.
    ok(await call(saveRouting(fg1.id, { bomId: bom1.id, operations: [{ sequence: 10, operationName: "Special turning", workCenterId: wcA.id, setupMinutes: 15, runMinutesPerUnit: 3 }] }, admin)));
    const jc7 = await mkJobcard({ itemId: fg1.id, qtyOrdered: 4, status: "DRAFT" });
    await prisma.productionBatch.create({ data: { number: "PB-T-1", date: today, jobcardId: jc7.id, itemId: fg1.id, bomId: bom1.id, qtyPlanned: 4 } });
    const bomPreview = ok(await call(previewApplyRouting(jc7.id, {}, admin)));
    assert.equal(bomPreview.source.routeKind, "BOM");
    assert.equal(bomPreview.source.bomDetected, true);
    assert.deepEqual(bomPreview.operations.map((o: DynamicJson) => [o.processName, o.estimatedHours]), [["Special turning", 0.45]]);
    const defaultPreview = ok(await call(previewApplyRouting(jc7.id, { bomId: null }, admin)));
    assert.equal(defaultPreview.source.routeKind, "DEFAULT");
    assert.equal(defaultPreview.operations.length, 3);
    const jc8 = await mkJobcard({ itemId: fg1.id, qtyOrdered: 2, status: "DRAFT" });
    await prisma.jobcardNote.create({ data: { jobcardId: jc8.id, kind: "BOM", body: "Planned from BOM BOM-FG1 — FG-1 build (rev 1) for 2 unit(s)" } });
    assert.equal(ok(await call(previewApplyRouting(jc8.id, {}, admin))).source.bomCode, "BOM-FG1");
    fails(await call(previewApplyRouting(jc8.id, { bomId: bomOther.id }, admin)), 422, /does not belong/);

    // Append keeps existing (unstarted) operations and numbers the new ones after them.
    const jc9 = await mkJobcard({ itemId: fg1.id, qtyOrdered: 2, status: "DRAFT", projectEngineerId: pe.id });
    await prisma.jobcardOperation.create({ data: { jobcardId: jc9.id, sequence: 5, processName: "Material check" } });
    const appended = ok(await call(applyRouting(jc9.id, { mode: "append", bomId: null, schedule: false }, pe)));
    assert.equal(appended.created, 3);
    assert.equal(appended.removed, 0);
    const jc9Ops = await opsOf(jc9.id);
    assert.deepEqual(jc9Ops.map((o) => [o.sequence, o.processName]), [[5, "Material check"], [10, "Turning"], [20, "Final inspection"], [30, "Heat treatment"]]);
    assert.ok(jc9Ops.every((o) => o.plannedStart === null), "schedule: false leaves dates empty");

    /* ── routing edits never rewrite jobcards: referenced steps are archived, others deleted ── */
    const [r10, r20, r30] = route.operations;
    const keep = (o: typeof r10) => ({ id: o.id, sequence: o.sequence, operationName: o.operationName, workCenterId: o.workCenterId, processId: o.processId, setupMinutes: o.setupMinutes, runMinutesPerUnit: o.runMinutesPerUnit, inspectionRequired: o.inspectionRequired });
    const trimmed = ok(await call(saveRouting(fg1.id, { operations: [keep(r10), { ...keep(r20), runMinutesPerUnit: 2.5 }] }, admin)));
    assert.deepEqual([trimmed.updated, trimmed.created, trimmed.deleted, trimmed.archived], [2, 0, 0, 1]);
    assert.equal((await prisma.routingOperation.findUniqueOrThrow({ where: { id: r30.id } })).isActive, false);
    assert.equal((await opsOf(jc1.id))[2].routingOperationId, r30.id, "the jobcard keeps its link and its copy");
    assert.equal(Number((await opsOf(jc1.id))[1].estimatedHours), 0.833, "jobcard estimates are a snapshot");
    ok(await call(saveRouting(fg1.id, { operations: [keep(r10), keep(r20), { sequence: 40, operationName: "Packing", setupMinutes: 1 }] }, admin)));
    const dropped = ok(await call(saveRouting(fg1.id, { operations: [keep(r10), keep(r20)] }, admin)));
    assert.equal(dropped.deleted, 1, "an unreferenced step is deleted");
    fails(await call(saveRouting(fg1.id, { operations: [{ ...keep(r10), id: r30.id }] }, admin)), 409, /not part of this routing/);
    const afterTrim = (await loadRouting(fg1.id))!;
    assert.equal(afterTrim.operations.length, 2);
    assert.equal(afterTrim.archivedOps, 1);

    /* ── copy from another item ── */
    const copied = ok(await call(copyRouting(fg2.id, fg1.id, {}, admin)));
    assert.equal(copied.copied, 2);
    assert.equal(copied.mode, "replace");
    assert.equal((await lastAudit("Routing", fg2.id))?.action, "COPY");
    const appendedCopy = ok(await call(copyRouting(fg2.id, fg1.id, { mode: "append" }, admin)));
    assert.equal(appendedCopy.copied, 2);
    assert.deepEqual((await loadRouting(fg2.id))!.operations.map((o) => o.sequence), [10, 20, 30, 40]);
    fails(await call(copyRouting(fg1.id, fg1.id, {}, admin)), 422, /different item/);
    const fromBom = ok(await call(copyRouting(sf1.id, fg1.id, { sourceBomId: bom1.id }, admin)));
    assert.equal(fromBom.copied, 1, "another item's BOM route can be the source");
    fails(await call(copyRouting(fg2.id, rm1.id, {}, admin)), 422, /RM-1 has no routing to copy/);
    fails(await call(copyRouting(rm1.id, fg1.id, {}, admin)), 422, /routings are for finished goods/);
    fails(await call(copyRouting(fg2.id, 999_999, {}, admin)), 404, /Source item not found/);
    ok(await call(updateWorkCenter(wcA.id, { isActive: false }, admin)));
    const blanked = ok(await call(copyRouting(sf1.id, fg1.id, {}, admin)));
    assert.match(blanked.warnings.join(" "), /work center WC-A is inactive — left blank/);
    assert.equal((await loadRouting(sf1.id))!.operations[0].workCenterId, null);
    ok(await call(updateWorkCenter(wcA.id, { isActive: true }, admin)));

    /* ── delete only unused work centers ── */
    fails(await call(deleteWorkCenter(wcA.id, admin)), 409, /used by .*routing operation\(s\).*deactivate it instead/);
    const cRes = ok(await call(createWorkCenter({ code: "WC-C", name: "Spare", machineIds: [m1.id] }, admin)));
    ok(await call(deleteWorkCenter(cRes.id, admin)));
    assert.equal(await prisma.workCenter.count({ where: { id: cRes.id } }), 0);
    assert.equal((await prisma.machine.findUniqueOrThrow({ where: { id: m1.id } })).workCenterId, null);
    assert.equal((await lastAudit("WorkCenter", cRes.id))?.action, "DELETE");
    fails(await call(deleteWorkCenter(cRes.id, admin)), 404, /not found/);
    assert.equal(await loadWorkCenter(cRes.id), null);

    /* ── re-plan the open operations of a jobcard ── */
    const replanned = ok(await call(planJobcardOperations(jc1.id, pe)));
    assert.equal(replanned.planned, 3);
    assert.ok(replanned.plannedStart >= todayISO());
    fails(await call(planJobcardOperations(jc1.id, pe2)), 403, /not assigned/);
    fails(await call(planJobcardOperations(jc3.id, admin)), 409, /completed/);
    fails(await call(planJobcardOperations(jc6.id, admin)), 422, /no open operations/);

    /* ── capacity: working days, holidays, efficiency, stations, windows, drill-down scope ── */
    const from = "2030-01-07"; // a Monday
    const capRes = ok(await call(createWorkCenter({ code: "WC-CAP", name: "Capacity test", departmentId: fab.id, capacityHoursPerDay: 8, efficiencyPct: 50, parallelStations: 2, costPerHour: 100 }, admin)));
    const wcCap = capRes.id as number;
    await prisma.holiday.create({ data: { date: D("2030-01-08"), name: "Test holiday" } });
    await prisma.shift.create({ data: { code: "S-PLANT", name: "Plant", startTime: "08:00", endTime: "16:00", daysMask: "1111100" } });
    await prisma.shift.create({ data: { code: "S-CAP", name: "Saturday shift", startTime: "08:00", endTime: "16:00", daysMask: "0000010", workCenterId: wcCap } });
    await prisma.shift.create({ data: { code: "S-OFF", name: "Sunday (inactive)", startTime: "08:00", endTime: "12:00", daysMask: "0000001", isActive: false, workCenterId: wcCap } });
    const cap1 = await mkJobcard({ itemId: fg1.id, status: "IN_PROGRESS", projectEngineerId: pe.id, startDate: D("2030-01-07"), endDate: D("2030-01-18") });
    const cap1Op = await prisma.jobcardOperation.create({ data: { jobcardId: cap1.id, sequence: 1, processName: "Long job", workCenterId: wcCap, status: "IN_PROGRESS", estimatedHours: 30, actualHours: 6 } });
    const cap2 = await mkJobcard({ itemId: fg1.id, status: "DRAFT", projectEngineerId: pe2.id });
    await prisma.jobcardOperation.create({ data: { jobcardId: cap2.id, sequence: 1, processName: "Rush job", workCenterId: wcCap, estimatedHours: 50, plannedStart: D("2030-01-14"), plannedEnd: D("2030-01-15") } });
    const cap3 = await mkJobcard({ itemId: fg1.id, status: "ON_HOLD" });
    await prisma.jobcardOperation.create({ data: { jobcardId: cap3.id, sequence: 1, processName: "Held job", workCenterId: wcCap, estimatedHours: 10 } });
    const cap4 = await mkJobcard({ itemId: fg1.id, status: "DRAFT" });
    const cap4Op = await prisma.jobcardOperation.create({ data: { jobcardId: cap4.id, sequence: 1, processName: "Loose job", estimatedHours: 3 } });
    const cap5 = await mkJobcard({ itemId: fg1.id, status: "IN_PROGRESS" });
    await prisma.jobcardOperation.create({ data: { jobcardId: cap5.id, sequence: 1, processName: "Done job", workCenterId: wcCap, status: "COMPLETED", estimatedHours: 99 } });
    const cap6 = await mkJobcard({ itemId: fg1.id, status: "DRAFT" });
    await prisma.jobcardOperation.create({ data: { jobcardId: cap6.id, sequence: 1, processName: "Late job", workCenterId: wcCap, estimatedHours: 4, plannedStart: D("2029-12-20"), plannedEnd: D("2030-01-01") } });
    const cap7 = await mkJobcard({ itemId: fg1.id, status: "DRAFT" });
    await prisma.jobcardOperation.create({ data: { jobcardId: cap7.id, sequence: 1, processName: "Overdue job", workCenterId: wcCap, estimatedHours: 5, plannedStart: inDays(-20), plannedEnd: inDays(-10) } });

    const capacity = await loadCapacity(admin, { from, weeks: 2 });
    assert.deepEqual(capacity.plan.weeks.map((w) => w.key), ["2030-01-07", "2030-01-14"]);
    const capRow = capacity.plan.rows.find((r) => r.workCenterId === wcCap)!;
    assert.equal(capRow.workingDaysLabel, "Mon–Sat", "its own Saturday shift runs in addition to the plant shift; inactive shifts are ignored");
    assert.equal(capRow.dailyCapacityHours, 8, "8 h × 2 stations × 50 %");
    // Week 1: Mon, Wed, Thu, Fri, Sat (Tue holiday) = 5 days → 40 h; 24 remaining h spread over the
    // 10 working days of 7–18 Jan → 2.4 h a day.
    assert.deepEqual([capRow.cells[0].requiredHours, capRow.cells[0].availableHours, capRow.cells[0].utilisationPct, capRow.cells[0].overloaded], [12, 40, 30, false]);
    // Week 2: 6 days → 48 h; 12 h + the 50 h rush job planned on Mon–Tue → overloaded.
    assert.deepEqual([capRow.cells[1].requiredHours, capRow.cells[1].availableHours, capRow.cells[1].utilisationPct, capRow.cells[1].overloaded], [62, 48, 129.2, true]);
    // Past due = the window ended before the real today; work due between today and a later plan
    // start ("Late job", planned 20 Dec 2029 – 1 Jan 2030) is shown before the horizon instead.
    assert.equal(capRow.pastDueHours, 5);
    assert.equal(capRow.beforeHours, 4);
    assert.equal(capacity.plan.from, from);
    assert.equal(capacity.plan.today, todayISO());
    assert.equal(capRow.unscheduledHours, 0, "on-hold work is left out by default");
    assert.deepEqual(capacity.onHold, { jobcards: 1, hours: 10, included: false });
    assert.equal(capacity.holidays.length, 1);
    const plantRow = capacity.plan.rows.find((r) => r.workCenterId === wcA.id)!;
    assert.equal(plantRow.workingDaysLabel, "Mon–Fri", "without shifts of its own a work center follows the plant shifts");
    assert.equal(plantRow.cells[0].availableHours, 54.4, "13.6 h × 4 days (Tue holiday)");
    assert.equal(plantRow.cells[1].availableHours, 68, "13.6 h × 5 days");

    const withHold = await loadCapacity(admin, { from, weeks: 2, includeOnHold: true });
    assert.equal(withHold.plan.rows.find((r) => r.workCenterId === wcCap)!.unscheduledHours, 10);
    const otherDept = await loadCapacity(admin, { from, weeks: 2, departmentId: mch.id });
    assert.equal(otherDept.plan.rows.some((r) => r.workCenterId === wcCap), false);
    assert.equal(otherDept.plan.rows.some((r) => r.workCenterId === wcA.id), true);

    const drill = (await loadCapacity(admin, { from, weeks: 2, workCenter: wcCap, bucket: "2030-01-14" })).drill!;
    assert.deepEqual(drill.rows.map((r) => [r.processName, r.hours, r.windowSource]), [["Rush job", 50, "OPERATION"], ["Long job", 12, "JOBCARD"]]);
    assert.equal(drill.totalHours, 62);
    assert.deepEqual(drill.hidden, { jobcards: 0, hours: 0 });
    const scopedDrill = (await loadCapacity(pe, { from, weeks: 2, workCenter: wcCap, bucket: "2030-01-14" })).drill!;
    assert.deepEqual(scopedDrill.rows.map((r) => r.operationId), [cap1Op.id], "a Project Engineer sees only their own jobcards");
    assert.deepEqual(scopedDrill.hidden, { jobcards: 1, hours: 50 });
    assert.equal(scopedDrill.totalHours, 62);
    const loose = (await loadCapacity(admin, { from, weeks: 2, workCenter: "none", bucket: "UNSCHEDULED" })).drill!;
    assert.equal(loose.workCenter, null);
    assert.ok(loose.rows.some((r) => r.operationId === cap4Op.id && r.hours === 3), "operations without a work center are listed");
    const pastDue = (await loadCapacity(admin, { from, weeks: 2, workCenter: wcCap, bucket: "PAST_DUE" })).drill!;
    assert.deepEqual(pastDue.rows.map((r) => r.processName), ["Overdue job"]);
    const before = (await loadCapacity(admin, { from, weeks: 2, workCenter: wcCap, bucket: "BEFORE" })).drill!;
    assert.deepEqual(before.rows.map((r) => [r.processName, r.hours]), [["Late job", 4]]);
    assert.match(before.bucketLabel, /Before 2030-01-07/);

    /* ── extension wiring: permissions and handlers ── */
    const perm = routingExt.permission!;
    const READ = { kind: "module", module: "routing", action: "read" };
    const WRITE = { kind: "module", module: "routing", action: "write" };
    assert.deepEqual(perm("GET", ["work-centers"]), READ);
    assert.deepEqual(perm("GET", ["work-centers", "5"]), READ);
    assert.deepEqual(perm("POST", ["work-centers"]), WRITE);
    assert.deepEqual(perm("PUT", ["work-centers", "5"]), WRITE);
    assert.deepEqual(perm("PUT", ["work-centers", "5", "machines"]), WRITE);
    assert.deepEqual(perm("DELETE", ["work-centers", "5"]), WRITE);
    assert.deepEqual(perm("GET", ["routings"]), READ);
    assert.deepEqual(perm("GET", ["routings", "5"]), READ);
    assert.deepEqual(perm("PUT", ["routings", "5"]), WRITE);
    assert.deepEqual(perm("POST", ["routings", "5", "copy-from", "6"]), WRITE);
    assert.deepEqual(perm("GET", ["jobcards", "5", "apply-routing"]), READ);
    assert.deepEqual(perm("POST", ["jobcards", "5", "apply-routing"]), WRITE);
    assert.deepEqual(perm("POST", ["jobcards", "5", "plan-operations"]), WRITE);
    assert.deepEqual(perm("GET", ["capacity"]), READ);
    assert.equal(perm("GET", ["routings", "abc"]), undefined);
    assert.equal(perm("POST", ["capacity"]), undefined);
    assert.equal(perm("DELETE", ["routings", "5"]), undefined);
    assert.equal(perm("GET", ["jobcards", "5", "activity"]), undefined, "other jobcard routes stay with their owners");

    const route403 = (method: "GET" | "POST" | "PUT" | "DELETE", path: string, user: SessionUser) => authorizeRoute(method, path.split("/").filter(Boolean), user)?.status ?? null;
    assert.equal(route403("GET", "/work-centers", staff), null);
    assert.equal(route403("GET", "/routings/1", dh), null);
    assert.equal(route403("POST", "/work-centers", staff), 403);
    assert.equal(route403("PUT", "/routings/1", staff), 403);
    assert.equal(route403("GET", "/capacity", operator), 403);
    assert.equal(route403("GET", "/work-centers", vendorUser), 403);
    assert.equal(route403("POST", "/jobcards/1/apply-routing", pe), null);
    assert.equal(route403("POST", "/jobcards/1/apply-routing", dh), 403);
    assert.equal(route403("GET", "/jobcards/1/apply-routing", dh), null);
    assert.equal(route403("PUT", "/routings/1", manager), null);
    assert.equal(route403("DELETE", "/work-centers/1", manager), null);
    assert.equal(route403("GET", "/routings/abc", admin), 404);

    const req = (url: string) => new NextRequest(new URL(url, "http://localhost"));
    const capRes2 = await routingExt.get!(req("/api/capacity?weeks=2&from=2030-01-07"), ["capacity"], admin);
    assert.equal(capRes2?.status, 200);
    assert.equal(((await capRes2!.json()) as DynamicJson).plan.weeks.length, 2);
    assert.equal((await routingExt.get!(req("/api/work-centers/999999"), ["work-centers", "999999"], admin))?.status, 404);
    assert.equal((await routingExt.get!(req("/api/work-centers"), ["work-centers"], admin))?.status, 200);
    const previewRes = await routingExt.get!(req(`/api/jobcards/${jc7.id}/apply-routing?bomId=default`), ["jobcards", String(jc7.id), "apply-routing"], admin);
    assert.equal(((await previewRes!.json()) as DynamicJson).source.routeKind, "DEFAULT");
    assert.equal((await routingExt.del!(req(`/api/work-centers/${wcA.id}`), ["work-centers", String(wcA.id)], admin))?.status, 409);
    assert.equal((await routingExt.put!(req(`/api/routings/${rm1.id}`), ["routings", String(rm1.id)], { operations: [op({})] }, admin))?.status, 422);
    assert.equal(await routingExt.get!(req("/api/items"), ["items"], admin), null, "routes of other modules are left alone");

    const fkErrors = await prisma.$queryRawUnsafe<{ count: number }[]>("PRAGMA foreign_key_check");
    assert.equal(fkErrors.length, 0);
  } finally {
    await db.cleanup();
  }
}

it("work centers, routings, apply-to-jobcard guard and capacity planning", { timeout: 180_000 }, run);
