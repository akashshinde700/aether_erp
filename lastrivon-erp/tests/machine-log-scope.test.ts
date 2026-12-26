import assert from "node:assert/strict";
import { it } from "node:test";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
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
function rejected(result: CallResult, status: number, contains?: string): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error);
  if (contains) assert.ok(String(result.body.error).includes(contains), `"${result.body.error}" should mention "${contains}"`);
}
const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);

it("production logs are row-scoped for operators, project engineers and department heads", { timeout: 120_000 }, async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const api = await import("../src/server/api/oee");
    const { oeeExt } = await import("../src/server/api/ext/oee");
    const { openableJobcardIds } = await import("../src/lib/scoping");
    const { addDays, dayToDate } = await import("../src/lib/oee");
    const { todayISO } = await import("../src/lib/format");

    /* ── fixtures: two departments, jobcards inside and outside an operator's scope ── */
    const mch = await prisma.department.create({ data: { code: "MCH", name: "Machining" } });
    const fab = await prisma.department.create({ data: { code: "FAB", name: "Fabrication" } });
    const mk = async (email: string, name: string, role: SessionUser["role"], departmentId: number | null = null): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name, role, departmentId, passwordHash: "unused" } });
      return { id: u.id, email: u.email, name: u.name, role, departmentId };
    };
    const admin = await mk("mls-admin@test", "Admin", "ADMIN");
    const manager = await mk("mls-manager@test", "Manager", "MANAGER");
    const headMch = await mk("mls-head-mch@test", "Head Machining", "DEPARTMENT_HEAD", mch.id);
    const headFab = await mk("mls-head-fab@test", "Head Fabrication", "DEPARTMENT_HEAD", fab.id);
    const headNone = await mk("mls-head-none@test", "Head Without Department", "DEPARTMENT_HEAD");
    const opA = await mk("mls-op-a@test", "Operator A", "OPERATOR", mch.id);
    const opB = await mk("mls-op-b@test", "Operator B", "OPERATOR", fab.id);
    const engineer = await mk("mls-pe@test", "Engineer", "PROJECT_ENGINEER");
    await prisma.department.update({ where: { id: mch.id }, data: { headUserId: headMch.id } });
    await prisma.department.update({ where: { id: fab.id }, data: { headUserId: headFab.id } });
    const m1 = await prisma.machine.create({ data: { code: "MLS-VMC", name: "VMC", departmentId: mch.id } });
    const m2 = await prisma.machine.create({ data: { code: "MLS-WLD", name: "Welder", departmentId: fab.id } });

    const jobcard = async (number: string, o: { cancelled?: boolean; operatorId?: number; engineerId?: number; opDept?: number }) => {
      const j = await prisma.jobcard.create({
        data: {
          number, date: new Date(), itemDescription: `Item of ${number}`, qtyOrdered: 10, status: o.cancelled ? "CANCELLED" : "IN_PROGRESS",
          assignedOperatorId: o.operatorId ?? null, projectEngineerId: o.engineerId ?? null,
        },
      });
      if (o.opDept) await prisma.jobcardOperation.create({ data: { jobcardId: j.id, sequence: 10, processName: "Operation", departmentId: o.opDept } });
      return j;
    };
    const jcIn = await jobcard("JC-MLS-IN", { operatorId: opA.id, opDept: mch.id }); // opA's job, with an operation in Machining
    const jcOut = await jobcard("JC-MLS-OUT", { operatorId: opB.id, opDept: fab.id }); // opB's job, Fabrication only
    const jcCancelled = await jobcard("JC-MLS-CXL", { cancelled: true, operatorId: opA.id, opDept: mch.id });
    const jcDrawing = await jobcard("JC-MLS-DRG", { engineerId: engineer.id }); // no operation; its drawing is assigned to Machining
    const drawing = await prisma.attachment.create({ data: { refType: "JOBCARD", refId: jcDrawing.id, filename: "D-MLS.pdf", storedName: "mls-d.pdf", mimeType: "application/pdf", size: 1 } });
    await prisma.assignment.create({ data: { attachmentId: drawing.id, departmentId: mch.id, assignedById: manager.id, assignedToId: headMch.id } });

    const day = addDays(todayISO(), -1);
    const log = async (machineId: number, jobcardId: number | null, createdById: number, operatorId: number | null = null) =>
      (await prisma.machineLog.create({
        data: { date: dayToDate(day), machineId, jobcardId, createdById, operatorId, plannedMinutes: 60, runMinutes: 50, totalQty: 10, goodQty: 10 },
      })).id;
    const L = {
      inScope: await log(m1.id, jcIn.id, manager.id), // opA's jobcard, Machining's operation
      outScope: await log(m2.id, jcOut.id, manager.id, opB.id), // opB's jobcard in Fabrication
      noJob: await log(m2.id, null, manager.id), // no jobcard
      ownOut: await log(m2.id, jcOut.id, opA.id, opA.id), // opA's own log on a jobcard outside his scope
      ranOut: await log(m2.id, jcOut.id, headFab.id, opA.id), // entered by the Fabrication head in opA's name
      cancelled: await log(m1.id, jcCancelled.id, manager.id), // history of opA's cancelled job
      drawing: await log(m1.id, jcDrawing.id, manager.id), // Machining holds the drawing
    };
    const every = sorted(Object.values(L));
    const range = `from=${addDays(day, -2)}&to=${todayISO()}`;
    const listIds = async (user: SessionUser) => sorted((ok(await call(api.listMachineLogs(new URLSearchParams(range), user))).rows as Json[]).map((r) => r.id));

    /* ── ADMIN and MANAGER see every row ── */
    assert.deepEqual(await listIds(admin), every);
    assert.deepEqual(await listIds(manager), every);
    assert.deepEqual(await api.machineLogWhereForUser(manager), {}, "no row filter for unscoped roles");
    assert.equal(ok(await call(api.getMachineLog(L.outScope, admin))).id, L.outScope);

    /* ── an operator: his jobcards' logs, his own logs and logs without a jobcard ── */
    assert.deepEqual(await listIds(opA), sorted([L.inScope, L.noJob, L.ownOut, L.ranOut, L.cancelled]));
    assert.deepEqual(await listIds(opB), sorted([L.outScope, L.noJob, L.ownOut, L.ranOut]), "logs of opB's jobcard, whoever entered them");
    rejected(await call(api.getMachineLog(L.outScope, opA)), 404, "not found");
    rejected(await call(api.getMachineLog(L.drawing, opA)), 404);
    assert.deepEqual(await call(api.getMachineLog(L.outScope, opA)), await call(api.getMachineLog(999_999, opA)), "out of scope reads exactly like missing");
    assert.equal(ok(await call(api.getMachineLog(L.ownOut, opA))).id, L.ownOut, "his own log, though the jobcard is not his");
    assert.equal(ok(await call(api.getMachineLog(L.ranOut, opA))).id, L.ranOut, "a log he ran as the operator");
    assert.equal(ok(await call(api.getMachineLog(L.noJob, opA))).id, L.noJob);
    // The pages AND the same filter into their own queries (here: the logs table of machine m2).
    const m2Rows = await prisma.machineLog.findMany({ where: { AND: [{ machineId: m2.id }, await api.machineLogWhereForUser(opA)] }, select: { id: true } });
    assert.deepEqual(sorted(m2Rows.map((r) => r.id)), sorted([L.noJob, L.ownOut, L.ranOut]));

    // Writes: out of scope is a 404 before the row rule; in scope the operator row rule still applies.
    rejected(await call(api.updateMachineLog(L.outScope, { remarks: "not my job" }, opA)), 404, "not found");
    rejected(await call(api.deleteMachineLog(L.outScope, opA)), 404, "not found");
    rejected(await call(api.updateMachineLog(L.noJob, { remarks: "someone else's" }, opA)), 403, "themselves");
    rejected(await call(api.deleteMachineLog(L.inScope, opA)), 403, "themselves");
    ok(await call(api.updateMachineLog(L.ownOut, { remarks: "Recounted the batch" }, opA)));
    assert.equal((await prisma.machineLog.findUniqueOrThrow({ where: { id: L.ownOut } })).remarks, "Recounted the batch");

    /* ── a department head: jobcards with an operation (or a drawing) in his department ── */
    assert.deepEqual(await listIds(headMch), sorted([L.inScope, L.noJob, L.cancelled, L.drawing]));
    assert.deepEqual(await listIds(headFab), sorted([L.outScope, L.noJob, L.ownOut, L.ranOut]));
    assert.deepEqual(await listIds(headNone), [L.noJob], "a head without a department sees only logs without a jobcard");
    rejected(await call(api.getMachineLog(L.outScope, headMch)), 404);
    rejected(await call(api.updateMachineLog(L.outScope, { remarks: "not my department" }, headMch)), 404, "not found");
    rejected(await call(api.deleteMachineLog(L.ranOut, headMch)), 404, "not found");
    assert.equal((await prisma.machineLog.findUniqueOrThrow({ where: { id: L.outScope } })).remarks, null, "the refused update changed nothing");
    assert.equal(await prisma.machineLog.count({ where: { id: L.ranOut } }), 1, "the refused delete removed nothing");
    assert.equal(await prisma.auditLog.count({ where: { entity: "MachineLog", entityId: { in: [L.outScope, L.ranOut] } } }), 0);
    ok(await call(api.updateMachineLog(L.inScope, { remarks: "Checked by machining" }, headMch)));
    ok(await call(api.updateMachineLog(L.outScope, { remarks: "Checked by fabrication" }, headFab)));

    /* ── a project engineer: the logs of his projects' jobcards ── */
    assert.deepEqual(await listIds(engineer), sorted([L.noJob, L.drawing]));

    /* ── jobcard links on the log pages: only where /jobcards/:id opens for the user ── */
    assert.deepEqual(await openableJobcardIds(opA, [jcIn.id, jcOut.id]), [jcIn.id], "his own log on jcOut shows the number as plain text");
    assert.deepEqual(sorted(await openableJobcardIds(headMch, [jcIn.id, jcDrawing.id])), sorted([jcIn.id, jcDrawing.id]),
      "a jobcard reached only through an operation in his department opens (and is linked) too");
    assert.deepEqual(await openableJobcardIds(headMch, [jcOut.id]), [], "another department's jobcard stays plain text");

    /* ── through the extension, as the router calls it: the user is passed on ── */
    const viaExt = (path: string, user: SessionUser) =>
      call(oeeExt.get!(new NextRequest(`http://localhost/api/${path}`), path.split("?")[0].split("/"), user));
    rejected(await viaExt(`machine-logs/${L.outScope}`, opA), 404);
    assert.equal(ok(await viaExt(`machine-logs/${L.inScope}`, opA)).id, L.inScope);
    const extList = ok(await viaExt(`machine-logs?${range}`, headMch));
    assert.deepEqual(sorted(extList.rows.map((r: Json) => r.id)), sorted([L.inScope, L.noJob, L.cancelled, L.drawing]));
    assert.equal(ok(await viaExt(`machine-logs?${range}`, manager)).rows.length, every.length);

    /* ── the jobcard picker still never offers a cancelled jobcard; the reach keeps it for history ── */
    const jobIds = async (where: Promise<Prisma.JobcardWhereInput>) => sorted((await prisma.jobcard.findMany({ where: await where, select: { id: true } })).map((j) => j.id));
    assert.deepEqual(await jobIds(api.jobcardPickerWhere(opA)), [jcIn.id]);
    assert.deepEqual(await jobIds(api.jobcardReachWhere(opA)), sorted([jcIn.id, jcCancelled.id]));
    assert.deepEqual(await jobIds(api.jobcardPickerWhere(headMch)), sorted([jcIn.id, jcDrawing.id]));
    assert.deepEqual(await jobIds(api.jobcardReachWhere(headMch)), sorted([jcIn.id, jcCancelled.id, jcDrawing.id]));
    assert.deepEqual(await jobIds(api.jobcardPickerWhere(manager)), sorted([jcIn.id, jcOut.id, jcDrawing.id]));
    assert.deepEqual(await api.jobcardPickerWhere(admin), { status: { not: "CANCELLED" } }, "unscoped roles: the status filter alone, as before");
    assert.deepEqual(await api.jobcardPickerWhere(opA), { AND: [{ status: { not: "CANCELLED" } }, await api.jobcardReachWhere(opA)] });
    assert.ok((await api.jobcardOptions(opA)).every((o) => o.id !== jcCancelled.id), "the form picker leaves the cancelled jobcard out");
    rejected(await call(api.createMachineLog({ date: todayISO(), machineId: m1.id, plannedMinutes: 60, runMinutes: 60, jobcardId: jcCancelled.id }, opA)), 422, "cancelled");
    rejected(await call(api.createMachineLog({ date: todayISO(), machineId: m1.id, plannedMinutes: 60, runMinutes: 60, jobcardId: jcOut.id }, opA)), 403, "not assigned");

    /* ── a department head may delete a log he reaches ── */
    ok(await call(api.deleteMachineLog(L.drawing, headMch)));
    assert.equal(await prisma.machineLog.count({ where: { id: L.drawing } }), 0);
    assert.equal(await prisma.auditLog.count({ where: { entity: "MachineLog", entityId: L.drawing, action: "DELETE" } }), 1);
  } finally {
    await db.cleanup();
  }
});
