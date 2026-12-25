import assert from "node:assert/strict";
import { after, it } from "node:test";
import type { NextRequest } from "next/server";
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
function rejected(result: CallResult, status: number, pattern?: RegExp): Json {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "an error message is returned");
  if (pattern) assert.match(String(result.body.error), pattern);
  return result.body;
}

const fakeReq = new Request("http://localhost/api/x") as unknown as NextRequest;

async function createContext() {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  const deptA = await prisma.department.create({ data: { code: "MCH", name: "Machining" } });
  const deptB = await prisma.department.create({ data: { code: "FAB", name: "Fabrication" } });
  const mk = async (email: string, role: string, extra: Record<string, unknown> = {}): Promise<SessionUser> => {
    const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role: role as never, ...extra } });
    return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId };
  };
  const users = {
    admin: await mk("admin@ox.test", "ADMIN"),
    manager: await mk("manager@ox.test", "MANAGER"),
    staff: await mk("staff@ox.test", "STAFF"),
    pe: await mk("pe@ox.test", "PROJECT_ENGINEER"),
    pe2: await mk("pe2@ox.test", "PROJECT_ENGINEER"),
    dhA: await mk("dha@ox.test", "DEPARTMENT_HEAD", { departmentId: deptA.id }),
    dhB: await mk("dhb@ox.test", "DEPARTMENT_HEAD", { departmentId: deptB.id }),
    opA: await mk("opa@ox.test", "OPERATOR", { departmentId: deptA.id }),
    opA2: await mk("opa2@ox.test", "OPERATOR", { departmentId: deptA.id }),
    opB: await mk("opb@ox.test", "OPERATOR", { departmentId: deptB.id }),
  };
  const company = await prisma.company.create({ data: { name: "Demo Works", gstin: "27AAAAA0000A1Z5" } });
  const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
  const fg = await prisma.item.create({ data: { code: "FG-SHAFT", name: "Drive shaft", uomId: nos.id, type: "FINISHED" } as never });
  const bar = await prisma.item.create({ data: { code: "RM-BAR", name: "Bar stock", uomId: nos.id, purchaseRate: 40 } as never });
  const bom = await prisma.bom.create({ data: { code: "BOM-SHAFT", name: "Shaft", finishedItemId: fg.id, items: { create: [{ itemId: bar.id, qty: 1 }] } } });
  const flags = (data: Record<string, unknown>) => prisma.company.update({ where: { id: company.id }, data });
  const documents = await import("../src/server/api/documents");
  const actions = await import("../src/server/api/actions");
  const tasks = await import("../src/server/api/operationTasks");
  const engine = await import("../src/server/api/operationEntries");
  const { operationEntriesExt } = await import("../src/server/api/ext/operationEntries");
  const seq = await import("../src/lib/opSequence");

  /** A jobcard through createDoc with one operation per name; `sequences` renumbers them. */
  const jobcard = async (names: string[], extra: Record<string, unknown> = {}, sequences?: number[]) => {
    const body = { itemId: fg.id, itemDescription: "Drive shafts", qtyOrdered: 10, bomId: bom.id, lines: names.map((processName) => ({ processName })), ...extra };
    const id = ok(await call(documents.createDoc("jobcards", body, users.admin))).id as number;
    const ops = await prisma.jobcardOperation.findMany({ where: { jobcardId: id }, orderBy: { sequence: "asc" } });
    if (sequences) {
      for (const [i, op] of ops.entries()) await prisma.jobcardOperation.update({ where: { id: op.id }, data: { sequence: sequences[i] } });
    }
    return { id, ops: ops.map((o) => o.id), number: (await prisma.jobcard.findUniqueOrThrow({ where: { id } })).number };
  };
  const status = (jcId: number, opId: number, body: Record<string, unknown>, user: SessionUser) =>
    call(actions.runOperationStatus(jcId, opId, body, user));
  const entry = (opId: number, body: Record<string, unknown>, user: SessionUser) =>
    call(operationEntriesExt.post!(fakeReq, ["jobcard-operations", String(opId), "entries"], body, user));
  const entries = (opId: number, user: SessionUser) =>
    call(operationEntriesExt.get!(fakeReq, ["jobcard-operations", String(opId), "entries"], user));
  const op = (id: number) => prisma.jobcardOperation.findUniqueOrThrow({ where: { id } });
  const qcResult = (id: number, body: Record<string, unknown>, user: SessionUser) =>
    call(actions.runAction("quality", id, "result", undefined, body, user));
  return { db, prisma, users, deptA, deptB, company, fg, flags, documents, actions, tasks, engine, operationEntriesExt, seq, jobcard, status, entry, entries, op, qcResult };
}

let shared: ReturnType<typeof createContext> | null = null;
const ctx = () => (shared ??= createContext());
after(async () => {
  if (shared) await (await shared).db.cleanup();
});

it("opSequence: refs keep multiples of 10, parallel groups, blockers, ASSIGNED, qtyIn and caps", async () => {
  const { seq } = await ctx();
  assert.deepEqual([1, 2, 3].map((n) => seq.operationRef("JC-26-00001", n)), ["JC-26-00001/10", "JC-26-00001/20", "JC-26-00001/30"]);
  assert.deepEqual([10, 20, 30].map((n) => seq.operationRef("JC-26-00001", n)), ["JC-26-00001/10", "JC-26-00001/20", "JC-26-00001/30"]);
  assert.equal(seq.operationRef("JC-1", 0), "JC-1/10");
  assert.equal(seq.operationRef("JC-1", 15), "JC-1/150");
  const refs = seq.operationRefs("JC-1", [{ id: 1, sequence: 1 }, { id: 2, sequence: 10 }, { id: 3, sequence: 20 }, { id: 4, sequence: 20 }]);
  assert.deepEqual([...refs.values()], ["JC-1/10-1", "JC-1/10-2", "JC-1/20-1", "JC-1/20-2"], "colliding refs stay unique");

  const ops = [
    { id: 1, sequence: 10, processName: "Cut", status: "COMPLETED", qtyGood: 10, entryCount: 1 },
    { id: 2, sequence: 20, processName: "Turn", status: "IN_PROGRESS", qtyGood: 6, entryCount: 2 },
    { id: 3, sequence: 20, processName: "Mill", status: "NOT_STARTED", qtyGood: 0, entryCount: 0 },
    { id: 4, sequence: 30, processName: "Pack", status: "NOT_STARTED", qtyGood: 0, entryCount: 0 },
  ];
  assert.deepEqual(seq.sequenceGroups(ops).map((g) => [g.sequence, g.ops.map((o) => o.id)]), [[10, [1]], [20, [2, 3]], [30, [4]]]);
  assert.deepEqual(seq.blockers(ops[2], ops), [], "operations of one group run in parallel");
  const b = seq.blockers(ops[3], ops);
  assert.deepEqual(b.map((x) => [x.opId, x.reason]), [[2, "NOT_DONE"], [3, "NOT_DONE"]]);
  assert.equal(seq.blockerMessage(b), "Finish operation 20 (Turn) first (and 1 more earlier operation)");
  // qtyIn: first group = ordered; else min good of the previous group; an unmeasured op passes its qtyIn through.
  assert.equal(seq.operationQtyIn(ops[0], ops, 10), 10);
  assert.equal(seq.operationQtyIn(ops[1], ops, 10), 10);
  assert.equal(seq.operationQtyIn(ops[3], ops, 10), 6, "min(6 measured, 10 passed through by the unmeasured Mill)");
  assert.equal(seq.operationQtyCap(6, 10), 6.6);
  assert.equal(seq.overQtyCap(6.6, 6.6), false);
  assert.equal(seq.overQtyCap(6.61, 6.6), true);
  // Inspection: a completed op that needs inspection blocks until PASS (or FAIL used as is).
  const insp = [{ id: 1, sequence: 1, processName: "Weld", status: "COMPLETED", inspectionRequired: true, inspection: { id: 9, number: "QC-1", result: "PENDING" } }, { id: 2, sequence: 2, processName: "Paint", status: "NOT_STARTED" }];
  assert.match(seq.blockerMessage(seq.blockers(insp[1], insp)), /^Operation 1 \(Weld\) is waiting for its in-process inspection QC-1/);
  insp[0].inspection = { id: 9, number: "QC-1", result: "FAIL", rejectDisposition: "USE_AS_IS" } as never;
  assert.deepEqual(seq.blockers(insp[1], insp), []);
  assert.equal(seq.displayOperationStatus({ status: "NOT_STARTED", taskCount: 1 }), "ASSIGNED");
  assert.equal(seq.displayOperationStatus({ status: "NOT_STARTED", assignedTo: "Ravi" }), "ASSIGNED");
  assert.equal(seq.displayOperationStatus({ status: "NOT_STARTED" }), "NOT_STARTED");
  assert.equal(seq.displayOperationStatus({ status: "IN_PROGRESS", taskCount: 2 }), "IN_PROGRESS");
});

it("ext declares only its own routes", async () => {
  const { operationEntriesExt: ext } = await ctx();
  assert.equal(ext.name, "operationEntries");
  assert.deepEqual(ext.permission!("POST", ["jobcard-operations", "5", "entries"]), { kind: "module", module: "jobcardFlow", action: "write" });
  assert.deepEqual(ext.permission!("GET", ["jobcard-operations", "5", "entries"]), { kind: "module", module: "jobcards", action: "read" });
  assert.equal(ext.permission!("PUT", ["jobcard-operations", "5", "entries"]), undefined);
  assert.equal(ext.permission!("PUT", ["jobcard-operations", "5", "plan"]), undefined);
  assert.equal(ext.permission!("POST", ["jobcards", "1", "operations", "2", "status"]), undefined);
  assert.equal(await ext.post!(fakeReq, ["jobcard-operations", "5", "plan"], {}, (await ctx()).users.admin), null);
  assert.equal(await ext.get!(fakeReq, ["jobcards", "1"], (await ctx()).users.admin), null);
});

it("flag off: the round-1 row scope pins hold and any sequence may start; completion writes the default entry", async () => {
  const c = await ctx();
  const { prisma, users } = c;
  const jc = await c.jobcard(["Weld", "Paint", "Pack"]);
  await prisma.jobcard.update({ where: { id: jc.id }, data: { projectEngineerId: users.pe.id, assignedOperatorId: users.opA.id } });
  const [opWeld, , opPlain] = jc.ops;
  await prisma.jobcardOperation.update({ where: { id: opPlain }, data: { departmentId: c.deptA.id } });
  const drawing = (name: string) => prisma.attachment.create({ data: { refType: "JOBCARD", refId: jc.id, filename: `${name}.pdf`, storedName: `${name}-ox.pdf`, mimeType: "application/pdf", size: 100 } });
  await prisma.assignment.create({ data: { attachmentId: (await drawing("a")).id, assignedById: users.admin.id, assignedToId: users.opA.id, departmentId: c.deptA.id } });
  await prisma.assignment.create({ data: { attachmentId: (await drawing("b")).id, assignedById: users.admin.id, assignedToId: users.opB.id, departmentId: c.deptB.id } });

  rejected(await c.status(jc.id, opPlain, { status: "IN_PROGRESS" }, users.dhB), 403);
  rejected(await c.status(jc.id, opPlain, { status: "IN_PROGRESS" }, users.pe2), 403);
  rejected(await c.status(jc.id, opPlain, { status: "IN_PROGRESS" }, users.opA2), 403);
  assert.equal((await c.op(opPlain)).status, "NOT_STARTED");
  const started = ok(await c.status(jc.id, opPlain, { status: "IN_PROGRESS" }, users.opA));
  assert.deepEqual([started.status, started.from, started.qtyIn], ["IN_PROGRESS", "NOT_STARTED", 10]);
  const afterStart = await c.op(opPlain);
  assert.equal(afterStart.startedById, users.opA.id);
  ok(await c.status(jc.id, opPlain, { status: "NOT_STARTED" }, users.dhA)); // no reason: nothing booked yet
  assert.equal((await c.op(opPlain)).startedAt, null);
  ok(await c.status(jc.id, opPlain, { status: "IN_PROGRESS" }, users.pe));
  assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: jc.id } })).status, "IN_PROGRESS");

  // Default entry: completing with nothing booked records qtyIn as good.
  const done = ok(await c.status(jc.id, opPlain, { status: "COMPLETED" }, users.staff));
  assert.ok(done.defaultEntryId);
  const rows = await prisma.jobcardOperationEntry.findMany({ where: { operationId: opPlain } });
  assert.equal(rows.length, 1);
  assert.deepEqual([Number(rows[0].qtyGood), rows[0].remarks], [10, c.engine.DEFAULT_ENTRY_REMARK]);
  const completed = await c.op(opPlain);
  assert.deepEqual([Number(completed.qtyGood), Number(completed.qtyIn), completed.completedById], [10, 10, users.staff.id]);
  // Skip keeps its rules: manager + reason.
  rejected(await c.status(jc.id, opWeld, { status: "SKIPPED", reason: "Not needed" }, users.staff), 403, /Only Admin or Manager can skip/);
  rejected(await c.status(jc.id, opWeld, { status: "SKIPPED" }, users.manager), 422, /reason is required when skipping/);
  ok(await c.status(jc.id, opWeld, { status: "SKIPPED", reason: "Bought-out weldment" }, users.manager));
  rejected(await c.status(jc.id, opWeld, { status: "BOGUS" }, users.manager), 400, /Status must be/);
});

it("sequence gate: blocks with 409, a manager override is stored, parallel groups run together", async () => {
  const c = await ctx();
  const { prisma, users } = c;
  await c.flags({ enforceOperationSequence: true });
  try {
    const jc = await c.jobcard(["Cut", "Turn", "Mill", "Pack"], {}, [10, 20, 20, 30]);
    const [cut, turn, mill, pack] = jc.ops;
    const blocked = rejected(await c.status(jc.id, turn, { status: "IN_PROGRESS" }, users.staff), 409, /^Finish operation 10 \(Cut\) first$/);
    assert.equal(blocked.code, "SEQUENCE_BLOCKED");
    assert.deepEqual(blocked.blockers.map((b: Json) => b.opId), [cut]);
    assert.equal(blocked.canOverride, false);
    rejected(await c.status(jc.id, turn, { status: "COMPLETED" }, users.staff), 409, /Finish operation 10/);
    rejected(await c.status(jc.id, turn, { status: "IN_PROGRESS", overrideReason: "Urgent" }, users.staff), 403, /Only Admin or Manager can override/);
    rejected(await c.status(jc.id, turn, { status: "IN_PROGRESS", overrideReason: "ok" }, users.manager), 422, /at least 3 characters/);

    ok(await c.status(jc.id, cut, { status: "IN_PROGRESS" }, users.staff));
    ok(await c.status(jc.id, cut, { status: "COMPLETED" }, users.staff));
    ok(await c.status(jc.id, turn, { status: "IN_PROGRESS" }, users.staff));
    ok(await c.status(jc.id, mill, { status: "IN_PROGRESS" }, users.staff)); // same group: parallel
    rejected(await c.status(jc.id, pack, { status: "IN_PROGRESS" }, users.staff), 409, /^Finish operation 20 \(Turn\) first \(and 1 more earlier operation\)$/);

    const overridden = ok(await c.status(jc.id, pack, { status: "IN_PROGRESS", overrideReason: "Customer wants packing material staged" }, users.manager));
    assert.equal(overridden.sequenceOverride, "Customer wants packing material staged");
    assert.equal((await c.op(pack)).overrideReason, "Customer wants packing material staged");
    assert.equal(await prisma.auditLog.count({ where: { action: "SEQUENCE_OVERRIDE", entity: "JobcardOperation", entityId: pack } }), 1);
    ok(await c.status(jc.id, pack, { status: "COMPLETED" }, users.staff)); // the stored override waives the completion gate
    // Resetting clears the override, so the gate applies again.
    ok(await c.status(jc.id, pack, { status: "NOT_STARTED", reason: "Packed too early" }, users.manager));
    assert.equal((await c.op(pack)).overrideReason, null);
    rejected(await c.status(jc.id, pack, { status: "IN_PROGRESS" }, users.staff), 409);
  } finally {
    await c.flags({ enforceOperationSequence: false });
  }
});

it("reset guard: free from IN_PROGRESS, manager + reason from COMPLETED / SKIPPED, 409 once a later sequence started", async () => {
  const c = await ctx();
  const { prisma, users } = c;
  const jc = await c.jobcard(["Cut", "Turn", "Pack"]);
  const [cut, turn, pack] = jc.ops;
  ok(await c.status(jc.id, cut, { status: "IN_PROGRESS" }, users.staff));
  ok(await c.status(jc.id, cut, { status: "NOT_STARTED" }, users.staff));
  ok(await c.status(jc.id, cut, { status: "IN_PROGRESS" }, users.staff));
  ok(await c.entry(cut, { qtyGood: 4 }, users.staff));
  rejected(await c.status(jc.id, cut, { status: "NOT_STARTED" }, users.staff), 403, /Output is already booked/);
  rejected(await c.status(jc.id, cut, { status: "NOT_STARTED" }, users.manager), 422, /Give a reason/);
  ok(await c.status(jc.id, cut, { status: "IN_PROGRESS" }, users.staff)); // same status: no-op
  ok(await c.status(jc.id, cut, { status: "COMPLETED" }, users.staff));
  assert.equal(await prisma.jobcardOperationEntry.count({ where: { operationId: cut } }), 1, "no default entry when output was booked");

  rejected(await c.status(jc.id, cut, { status: "NOT_STARTED" }, users.staff), 403, /Only Admin or Manager can reopen a completed operation/);
  rejected(await c.status(jc.id, cut, { status: "IN_PROGRESS" }, users.staff), 403, /reopen/);
  rejected(await c.status(jc.id, cut, { status: "NOT_STARTED" }, users.manager), 422, /Give a reason for reopening operation 1 \(Cut\)/);
  ok(await c.status(jc.id, turn, { status: "IN_PROGRESS" }, users.staff));
  rejected(await c.status(jc.id, cut, { status: "IN_PROGRESS", reason: "Burr on OD" }, users.manager), 409,
    /^Operation 2 \(Turn\) has already started — reset it before reopening operation 1 \(Cut\)$/);
  ok(await c.status(jc.id, turn, { status: "NOT_STARTED" }, users.staff));
  const reopened = ok(await c.status(jc.id, cut, { status: "IN_PROGRESS", reason: "Burr on OD" }, users.manager));
  assert.equal(reopened.from, "COMPLETED");
  const cutRow = await c.op(cut);
  assert.deepEqual([cutRow.status, cutRow.completedAt, cutRow.completedById], ["IN_PROGRESS", null, null]);
  assert.match(cutRow.notes ?? "", /Reopened by manager@ox\.test \(completed → in progress\): Burr on OD/);
  assert.equal(await prisma.auditLog.count({ where: { action: "REOPEN", entityId: cut } }), 1);

  ok(await c.status(jc.id, pack, { status: "SKIPPED", reason: "Customer packs" }, users.manager));
  rejected(await c.status(jc.id, pack, { status: "NOT_STARTED" }, users.staff), 403, /reopen a skipped operation/);
  ok(await c.status(jc.id, pack, { status: "NOT_STARTED", reason: "Packing back in scope" }, users.manager));
});

it("entries: tolerance cap and manager override, hours, retired machine 422, downtime warning, operator scope, totals", async () => {
  const c = await ctx();
  const { prisma, users } = c;
  const jc = await c.jobcard(["Cut", "Turn"]);
  await prisma.jobcard.update({ where: { id: jc.id }, data: { assignedOperatorId: users.opA.id } });
  const [cut, turn] = jc.ops;
  const m1 = await prisma.machine.create({ data: { code: "OX-M1", name: "Bandsaw" } });
  const retired = await prisma.machine.create({ data: { code: "OX-M2", name: "Old lathe", status: "RETIRED" } });
  const broken = await prisma.machine.create({ data: { code: "OX-M3", name: "Lathe" } });
  await prisma.machineDowntime.create({ data: { machineId: broken.id, startAt: new Date(Date.now() - 3600_000), category: "BREAKDOWN" } });

  rejected(await c.entry(cut, { qtyGood: 1, hours: 721 }, users.staff), 422, /^Hours: must be between 0 and 720$/);
  rejected(await c.entry(cut, { qtyGood: -1 }, users.staff), 422, /^Good qty:/);
  rejected(await c.entry(cut, {}, users.staff), 422, /Enter a good, rejected or rework quantity/);
  rejected(await c.entry(cut, { qtyGood: 1, machineId: retired.id }, users.staff), 422, /OX-M2 is retired/);
  rejected(await c.entry(cut, { qtyGood: 1, date: "2999-01-01" }, users.staff), 422, /future/);
  assert.equal((await c.op(cut)).status, "NOT_STARTED", "refused entries do not start the operation");

  const first = ok(await c.entry(cut, { qtyGood: 6, hours: 2.5, machineId: m1.id, remarks: "First batch" }, users.staff));
  assert.equal(first.started, true);
  assert.deepEqual([first.operation.qtyIn, first.operation.cap, first.operation.qtyGood], [10, 11, 6]);
  const warned = ok(await c.entry(cut, { qtyGood: 2, qtyRework: 1, hours: 1, machineId: broken.id }, users.staff));
  assert.match(warned.warnings.join(" "), /OX-M3 has an open breakdown/);
  const over = rejected(await c.entry(cut, { qtyGood: 2, qtyRejected: 1 }, users.staff), 422, /would pass the limit of 11/);
  assert.deepEqual([over.code, over.qtyIn, over.cap, over.booked], ["QTY_OVER_TOLERANCE", 10, 11, 9]);
  rejected(await c.entry(cut, { qtyGood: 2, qtyRejected: 1, overrideReason: "Extra blanks" }, users.staff), 403, /Only Admin or Manager can book more/);
  ok(await c.entry(cut, { qtyGood: 2, qtyRejected: 1, overrideReason: "Two spare blanks cut from offcut" }, users.manager));
  rejected(await c.entry(cut, { reworkCleared: 2, qtyGood: 2 }, users.staff), 422, /only 1 is waiting for rework/);
  ok(await c.entry(cut, { reworkCleared: 1, qtyGood: 1 }, users.staff));
  const row = await c.op(cut);
  assert.deepEqual([Number(row.qtyGood), Number(row.qtyRejected), Number(row.qtyRework), Number(row.actualHours), row.machineId], [11, 1, 0, 3.5, m1.id]);

  // Operators book their own output only.
  rejected(await c.entry(turn, { qtyGood: 1, operatorId: users.opA2.id }, users.opA), 403, /own output/);
  rejected(await c.entry(turn, { qtyGood: 1 }, users.opA2), 403);
  const own = ok(await c.entry(turn, { qtyGood: 5, hours: 1 }, users.opA));
  assert.equal(own.operation.qtyIn, 11, "qtyIn = good of the previous group");
  assert.equal((await prisma.jobcardOperationEntry.findFirstOrThrow({ where: { operationId: turn } })).operatorId, users.opA.id);
  rejected(await c.entry(turn, { qtyGood: 1, operatorId: users.dhA.id }, users.staff), 422, /active Operator or Staff/);

  // complete:true completes after the entry; then the operation takes no more output.
  const fin = ok(await c.entry(turn, { qtyGood: 6, complete: true }, users.staff));
  assert.equal(fin.completed, true);
  assert.equal((await c.op(turn)).status, "COMPLETED");
  assert.equal(await prisma.jobcardOperationEntry.count({ where: { operationId: turn } }), 2, "no default entry on top of booked output");
  rejected(await c.entry(turn, { qtyGood: 1 }, users.staff), 409, /is completed/);

  const view = ok(await c.entries(cut, users.staff));
  assert.equal(view.entries.length, 4);
  assert.equal(view.operation.ref, `${jc.number}/10`);
  assert.ok(!view.machines.some((m: Json) => m.id === retired.id), "retired machines are not offered");
  assert.equal(view.machines.find((m: Json) => m.id === broken.id).down, true);
  assert.equal(view.canOverride, false);
  rejected(await c.entries(cut, users.opA2), 403);
});

it("quantity flow: set-up hours alone measure nothing; a completion with only hours booked writes the default entry", async () => {
  const c = await ctx();
  const { prisma, users } = c;
  const jc = await c.jobcard(["Cut", "Turn", "Pack"]);
  const [cut, turn, pack] = jc.ops;
  const setup = ok(await c.entry(cut, { hours: 1.5, remarks: "Saw set-up" }, users.staff));
  assert.deepEqual([setup.started, setup.operation.qtyIn, setup.operation.booked], [true, 10, 0]);
  // The next operation still receives the ordered quantity (it used to drop to 0 and refuse every booking).
  const turned = ok(await c.entry(turn, { qtyGood: 4 }, users.staff));
  assert.deepEqual([turned.operation.qtyIn, turned.operation.cap], [10, 11]);
  const done = ok(await c.status(jc.id, cut, { status: "COMPLETED" }, users.staff));
  assert.ok(done.defaultEntryId, "only hours were booked, so the completion books the incoming quantity as good");
  const cutRow = await c.op(cut);
  assert.deepEqual([Number(cutRow.qtyGood), Number(cutRow.actualHours)], [10, 1.5]);
  assert.equal(await prisma.jobcardOperationEntry.count({ where: { operationId: cut } }), 2);
  const view = await c.engine.operationExecutionView(prisma, jc.id);
  assert.deepEqual(view.ops.map((o) => [o.id, o.qtyIn]), [[cut, 10], [turn, 10], [pack, 4]], "Pack takes the 4 good measured on Turn");
  // Booked output, even all of it rejected, is never topped up by a default entry.
  const jc2 = await c.jobcard(["Weld", "Paint"]);
  ok(await c.entry(jc2.ops[0], { qtyRejected: 10, remarks: "Wrong filler wire" }, users.staff));
  const scrapped = ok(await c.status(jc2.id, jc2.ops[0], { status: "COMPLETED" }, users.staff));
  assert.equal(scrapped.defaultEntryId, null);
  assert.equal((await c.engine.operationExecutionView(prisma, jc2.id)).ops[1].qtyIn, 0, "nothing good reached Paint");
});

it("reset with booked output keeps the start record, so a routing replace cannot delete the entries", async () => {
  const c = await ctx();
  const { prisma, users } = c;
  const routing = await import("../src/server/api/routing");
  const jc = await c.jobcard(["Saw", "Mill"]);
  const [saw] = jc.ops;
  ok(await c.entry(saw, { qtyGood: 4, hours: 0 }, users.staff));
  const startedAt = (await c.op(saw)).startedAt;
  assert.ok(startedAt);
  rejected(await c.status(jc.id, saw, { status: "NOT_STARTED" }, users.staff), 403, /Output is already booked/);
  ok(await c.status(jc.id, saw, { status: "NOT_STARTED", reason: "Started on the wrong lot" }, users.manager));
  const row = await c.op(saw);
  assert.deepEqual([row.status, row.startedAt?.toISOString(), Number(row.qtyGood)], ["NOT_STARTED", startedAt.toISOString(), 4]);
  assert.match(row.notes ?? "", /Sent back by manager@ox\.test \(in progress → not started\): Started on the wrong lot/);
  assert.equal(await prisma.auditLog.count({ where: { action: "RESET", entity: "JobcardOperation", entityId: saw } }), 1);
  const plan = await routing.planApplyRouting(prisma, jc.id, { mode: "replace" });
  assert.deepEqual(plan.existing.started.map((s: Json) => [s.processName, s.reason]), [["Saw", "start recorded"]]);
  assert.ok(plan.blockers.some((b: Json) => b.status === 409), "routing replace is refused while work is recorded");
  assert.equal(await prisma.jobcardOperationEntry.count({ where: { operationId: saw } }), 1);
  // Restarting keeps the original start time.
  ok(await c.status(jc.id, saw, { status: "IN_PROGRESS" }, users.staff));
  assert.equal((await c.op(saw)).startedAt?.toISOString(), startedAt.toISOString());
});

it("entry reversal: manager only, once, open operations only; a reopened operation's default entry can be replaced by real output", async () => {
  const c = await ctx();
  const { prisma, users } = c;
  const reverse = (opId: number, entryId: number, body: Record<string, unknown>, user: SessionUser) =>
    call(c.operationEntriesExt.post!(fakeReq, ["jobcard-operations", String(opId), "entries", String(entryId), "reverse"], body, user));
  assert.deepEqual(c.operationEntriesExt.permission!("POST", ["jobcard-operations", "5", "entries", "9", "reverse"]), { kind: "module", module: "jobcardFlow", action: "write" });
  assert.equal(c.operationEntriesExt.permission!("GET", ["jobcard-operations", "5", "entries", "9", "reverse"]), undefined);

  const jc = await c.jobcard(["Cut", "Turn"]);
  const [cut, turn] = jc.ops;
  const first = ok(await c.entry(cut, { qtyGood: 8, hours: 2 }, users.staff));
  const typo = ok(await c.entry(cut, { qtyGood: 2, hours: 1 }, users.staff));
  rejected(await reverse(cut, typo.entry.id, { reason: "Typed 2 instead of 1" }, users.staff), 403, /Only Admin or Manager/);
  rejected(await reverse(cut, typo.entry.id, {}, users.manager), 422, /Give a reason/);
  rejected(await reverse(turn, typo.entry.id, { reason: "Wrong operation" }, users.manager), 404);
  const undone = ok(await reverse(cut, typo.entry.id, { reason: "Typed 2 instead of 1" }, users.manager));
  assert.deepEqual([undone.reversed, undone.operation.qtyGood, undone.operation.actualHours], [typo.entry.id, 8, 2]);
  rejected(await reverse(cut, typo.entry.id, { reason: "Again" }, users.manager), 409, /already reversed/);
  rejected(await reverse(cut, undone.entry.id, { reason: "Undo the undo" }, users.manager), 409, /cannot be reversed/);
  const log = ok(await c.entries(cut, users.manager)).entries as Json[];
  assert.equal(log.find((e) => e.id === typo.entry.id).reversedById, undone.entry.id);
  assert.deepEqual([log.find((e) => e.id === undone.entry.id).reversesId, log.find((e) => e.id === undone.entry.id).qtyGood], [typo.entry.id, -2]);
  assert.equal(await prisma.auditLog.count({ where: { action: "ENTRY_REVERSE", entityId: cut } }), 1);

  // Completed operations are reopened first; then the booking can be replaced.
  ok(await c.status(jc.id, cut, { status: "COMPLETED" }, users.staff));
  rejected(await reverse(cut, first.entry.id, { reason: "Recount" }, users.manager), 409, /reopen it/);

  // Rework booked back later must be reversed first (the rework balance would go negative).
  const jc2 = await c.jobcard(["Weld"]);
  const w = jc2.ops[0];
  const reworked = ok(await c.entry(w, { qtyGood: 5, qtyRework: 2 }, users.staff));
  const cleared = ok(await c.entry(w, { reworkCleared: 2, qtyGood: 2 }, users.staff));
  rejected(await reverse(w, reworked.entry.id, { reason: "Rework was miscounted" }, users.manager), 409, /reverse that later entry first/);
  ok(await reverse(w, cleared.entry.id, { reason: "Re-weld not done yet" }, users.manager));
  ok(await reverse(w, reworked.entry.id, { reason: "Rework was miscounted" }, users.manager));
  const wRow = await c.op(w);
  assert.deepEqual([Number(wRow.qtyGood), Number(wRow.qtyRework)], [0, 0]);

  // A completion with nothing booked writes the default entry; after a reopen it can be reversed and
  // the real count booked, and the next completion adds no second default entry.
  const jc3 = await c.jobcard(["Bend", "Pack"]);
  const [bend] = jc3.ops;
  const auto = ok(await c.status(jc3.id, bend, { status: "COMPLETED" }, users.staff));
  ok(await c.status(jc3.id, bend, { status: "IN_PROGRESS", reason: "Count the parts properly" }, users.manager));
  ok(await reverse(bend, auto.defaultEntryId, { reason: "Assumed count, 3 parts were scrapped" }, users.manager));
  ok(await c.entry(bend, { qtyGood: 7, qtyRejected: 3 }, users.staff));
  const recount = ok(await c.status(jc3.id, bend, { status: "COMPLETED" }, users.staff));
  assert.equal(recount.defaultEntryId, null);
  assert.deepEqual([Number((await c.op(bend)).qtyGood), (await c.engine.operationExecutionView(prisma, jc3.id)).ops[1].qtyIn], [7, 7]);

  // Less good output upstream may not leave a later operation holding more than its input allows.
  const jc4 = await c.jobcard(["Saw", "Drill"]);
  const [saw, drill] = jc4.ops;
  ok(await c.entry(saw, { qtyGood: 6 }, users.staff));
  const twice = ok(await c.entry(saw, { qtyGood: 4 }, users.staff));
  ok(await c.entry(drill, { qtyGood: 9 }, users.staff));
  rejected(await reverse(saw, twice.entry.id, { reason: "Counted twice" }, users.manager), 409, /\(Drill\) already booked 9, more than/);
  assert.equal(Number((await c.op(saw)).qtyGood), 10, "the refused reversal changed nothing");
  assert.equal(await prisma.jobcardOperationEntry.count({ where: { operationId: saw } }), 2);
  const drillEntry = (await prisma.jobcardOperationEntry.findFirstOrThrow({ where: { operationId: drill } })).id;
  ok(await reverse(drill, drillEntry, { reason: "Booked on the wrong card" }, users.manager));
  ok(await reverse(saw, twice.entry.id, { reason: "Counted twice" }, users.manager));
  assert.equal((await c.engine.operationExecutionView(prisma, jc4.id)).ops[1].cap, 6.6);
});

it("a pending in-process QC reused at re-completion follows the good quantity", async () => {
  const c = await ctx();
  const { prisma, users } = c;
  const jc = await c.jobcard(["Weld"]);
  const [weld] = jc.ops;
  await prisma.jobcardOperation.update({ where: { id: weld }, data: { inspectionRequired: true } });
  ok(await c.entry(weld, { qtyGood: 6 }, users.staff));
  const first = ok(await c.status(jc.id, weld, { status: "COMPLETED" }, users.staff));
  assert.equal(Number((await prisma.qualityCheck.findUniqueOrThrow({ where: { id: first.qualityCheck.id } })).inspectedQty), 6);
  ok(await c.status(jc.id, weld, { status: "IN_PROGRESS", reason: "Balance of the lot found" }, users.manager));
  ok(await c.entry(weld, { qtyGood: 3 }, users.staff));
  const again = ok(await c.status(jc.id, weld, { status: "COMPLETED" }, users.staff));
  assert.equal(again.qualityCheck.id, first.qualityCheck.id, "the waiting inspection is reused");
  assert.equal(Number((await prisma.qualityCheck.findUniqueOrThrow({ where: { id: first.qualityCheck.id } })).inspectedQty), 9);
  assert.equal(await prisma.qualityCheck.count({ where: { operationId: weld } }), 1);
});

it("in-process QC from the operation flag and the routing flag; the next group waits for a PASS", async () => {
  const c = await ctx();
  const { prisma, users } = c;
  await c.flags({ enforceOperationSequence: true });
  try {
    const jc = await c.jobcard(["Weld", "Grind", "Paint"]);
    const [weld, grind, paint] = jc.ops;
    await prisma.jobcardOperation.update({ where: { id: weld }, data: { inspectionRequired: true } });
    const routing = await prisma.routingOperation.create({ data: { itemId: c.fg.id, sequence: 20, operationName: "Grind", inspectionRequired: true } });
    await prisma.jobcardOperation.update({ where: { id: grind }, data: { routingOperationId: routing.id } });

    ok(await c.status(jc.id, weld, { status: "IN_PROGRESS" }, users.staff));
    const done = ok(await c.status(jc.id, weld, { status: "COMPLETED" }, users.staff));
    assert.ok(done.qualityCheck?.number);
    const qc = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: done.qualityCheck.id } });
    assert.deepEqual([qc.stage, qc.result, qc.operationId, qc.jobcardId, qc.refType, qc.refNo, qc.autoCreated, Number(qc.inspectedQty)],
      ["IN_PROCESS", "PENDING", weld, jc.id, "JOBCARD", jc.number, true, 10]);
    assert.ok(await prisma.notification.count({ where: { link: `/quality/${qc.id}` } }) >= 1, "QC sign-off holders are told");

    const wait = rejected(await c.status(jc.id, grind, { status: "IN_PROGRESS" }, users.staff), 409, /waiting for its in-process inspection QC-/);
    assert.equal(wait.blockers[0].reason, "INSPECTION_PENDING");
    rejected(await c.qcResult(qc.id, { result: "PASS" }, users.staff), 403, /sign-off|sign off/i);

    // FAIL keeps the next group blocked; rework (manager reopen) and a re-inspection PASS clear it.
    ok(await c.qcResult(qc.id, { result: "FAIL", acceptedQty: 7, rejectedQty: 3, remarks: "Porosity on 3 joints" }, users.admin));
    const failed = await prisma.qualityCheck.findUniqueOrThrow({ where: { id: qc.id } });
    assert.ok(failed.dispositionPostedAt, "the OPERATION branch lets the gate stamp dispositionPostedAt");
    rejected(await c.status(jc.id, grind, { status: "IN_PROGRESS" }, users.staff), 409, /failed its in-process inspection/);
    ok(await c.status(jc.id, weld, { status: "IN_PROGRESS", reason: "Re-weld the porous joints" }, users.manager));
    const redo = ok(await c.status(jc.id, weld, { status: "COMPLETED" }, users.staff));
    assert.notEqual(redo.qualityCheck.id, qc.id, "a re-inspection is raised");
    assert.equal(await prisma.jobcardOperationEntry.count({ where: { operationId: weld } }), 1, "the first default entry stays the only one");
    ok(await c.qcResult(redo.qualityCheck.id, { result: "PASS" }, users.admin));
    ok(await c.status(jc.id, grind, { status: "IN_PROGRESS" }, users.staff));

    // The routing operation's flag raises the QC too; a manager may override the wait.
    const grindDone = ok(await c.status(jc.id, grind, { status: "COMPLETED" }, users.staff));
    assert.ok(grindDone.qualityCheck, "inspection from routingOperation.inspectionRequired");
    rejected(await c.status(jc.id, paint, { status: "IN_PROGRESS" }, users.staff), 409, /Operation 2 \(Grind\) is waiting/);
    ok(await c.status(jc.id, paint, { status: "IN_PROGRESS", overrideReason: "Inspector on leave, paint primer only" }, users.manager));
  } finally {
    await c.flags({ enforceOperationSequence: false });
  }
  // Flag off: the QC is still raised, but nothing waits for it.
  const jc2 = await c.jobcard(["Weld", "Paint"]);
  await prisma.jobcardOperation.update({ where: { id: jc2.ops[0] }, data: { inspectionRequired: true } });
  const raised = ok(await c.status(jc2.id, jc2.ops[0], { status: "COMPLETED" }, users.staff));
  assert.ok(raised.qualityCheck);
  ok(await c.status(jc2.id, jc2.ops[1], { status: "IN_PROGRESS" }, users.staff));
});

it("project start: the first started operation of a project jobcard moves its PLANNING project to ACTIVE", async () => {
  const c = await ctx();
  const { prisma, users } = c;
  await c.flags({ requireProjectApproval: false });
  const project = await prisma.project.create({ data: { code: "PRJ-OX-1", name: "Conveyor line" } });
  assert.equal(project.status, "PLANNING");
  const jc = await c.jobcard(["Cut", "Turn"], { projectId: project.id });
  const first = ok(await c.status(jc.id, jc.ops[1], { status: "IN_PROGRESS" }, users.staff));
  assert.equal(first.projectStarted, "PRJ-OX-1");
  const startedProject = await prisma.project.findUniqueOrThrow({ where: { id: project.id } });
  assert.equal(startedProject.status, "ACTIVE");
  assert.equal(await prisma.auditLog.count({ where: { action: "START", entity: "Project", entityId: project.id } }), 1);
  const second = ok(await c.status(jc.id, jc.ops[0], { status: "IN_PROGRESS" }, users.staff));
  assert.equal(second.projectStarted, null, "only the first start moves the project");

  // Approval required and missing: the operation starts, the project stays in planning with a warning.
  const unapproved = await prisma.project.create({ data: { code: "PRJ-OX-2", name: "Spare shafts" } });
  const jc2 = await c.jobcard(["Cut"], { projectId: unapproved.id });
  await c.flags({ requireProjectApproval: true });
  try {
    const res = ok(await c.status(jc2.id, jc2.ops[0], { status: "IN_PROGRESS" }, users.staff));
    assert.equal(res.projectStarted, null);
    assert.match(res.warnings.join(" "), /stays in planning/);
    assert.equal((await prisma.project.findUniqueOrThrow({ where: { id: unapproved.id } })).status, "PLANNING");
  } finally {
    await c.flags({ requireProjectApproval: false });
  }
});

it("operator tasks: the sequence gate applies to task start; task completion records starter, default entry and QC", async () => {
  const c = await ctx();
  const { prisma, users } = c;
  const jc = await c.jobcard(["Cut", "Turn"]);
  const [cut, turn] = jc.ops;
  await prisma.jobcardOperation.update({ where: { id: turn }, data: { departmentId: c.deptA.id, inspectionRequired: true } });
  ok(await call(c.tasks.assignOperationTasks(jc.id, turn, { userIds: [users.opA.id], departmentId: c.deptA.id }, users.manager)));
  const task = await prisma.jobcardOperationAssignee.findFirstOrThrow({ where: { operationId: turn } });
  const view = await c.engine.operationExecutionView(prisma, jc.id);
  assert.equal(view.ops.find((o) => o.id === turn)?.displayStatus, "ASSIGNED");
  await c.flags({ enforceOperationSequence: true });
  try {
    rejected(await call(c.actions.runAction("operation-tasks", task.id, "start", undefined, {}, users.opA)), 409, /^Finish operation 1 \(Cut\) first$/);
    rejected(await c.entry(turn, { qtyGood: 1 }, users.opA), 409, /start your task first/);
    ok(await c.status(jc.id, cut, { status: "COMPLETED" }, users.staff));
    ok(await call(c.actions.runAction("operation-tasks", task.id, "start", undefined, {}, users.opA)));
    const running = await c.op(turn);
    assert.deepEqual([running.status, running.startedById, Number(running.qtyIn)], ["IN_PROGRESS", users.opA.id, 10]);
    ok(await c.entry(turn, { qtyGood: 9, qtyRejected: 1 }, users.opA));
    ok(await call(c.actions.runAction("operation-tasks", task.id, "submit", undefined, { remarks: "Turned to size" }, users.opA)));
    const approved = ok(await call(c.actions.runAction("operation-tasks", task.id, "approve", undefined, { remarks: "OK" }, users.dhA)));
    assert.ok(approved.qualityCheck?.number, "completing through the task raises the in-process QC");
    const doneRow = await c.op(turn);
    assert.deepEqual([doneRow.status, doneRow.completedById, Number(doneRow.qtyGood)], ["COMPLETED", users.dhA.id, 9]);
    assert.equal(await prisma.jobcardOperationEntry.count({ where: { operationId: turn } }), 1);
  } finally {
    await c.flags({ enforceOperationSequence: false });
  }
});

it("createOperationFromProcess: next ten on routed jobcards, next number otherwise, inspection flag in the same transaction", async () => {
  const c = await ctx();
  const { prisma, users } = c;
  const routed = await c.jobcard(["Cut", "Turn"], {}, [10, 20]);
  const added = ok(await call(c.tasks.createOperationFromProcess(routed.id, { processName: "Final check", inspectionRequired: true }, users.admin)));
  const row = await c.op(Number(added.operationId));
  assert.deepEqual([row.sequence, row.inspectionRequired], [30, true]);
  const plain = await c.jobcard(["Cut", "Turn", "Pack"]);
  const next = ok(await call(c.tasks.createOperationFromProcess(plain.id, { processName: "Deburr" }, users.admin)));
  const plainRow = await c.op(Number(next.operationId));
  assert.deepEqual([plainRow.sequence, plainRow.inspectionRequired], [4, false]);
  assert.equal((await c.engine.operationExecutionView(prisma, plain.id)).ops.find((o) => o.id === plainRow.id)?.ref, `${plain.number}/40`);
});
