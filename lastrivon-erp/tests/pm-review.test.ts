import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Regression tests for the review of the project-management module (src/server/api/pm.ts):
 * rate confidentiality, costing of hours booked before a rate was set, the status machine,
 * hour validation on the weekly grid, completion guards and assignee rights.
 */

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
function rejected(result: CallResult, status: number, pattern?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error);
  if (pattern) assert.match(result.body.error, pattern);
}

type Role = SessionUser["role"];

describe("project management review: costing, rights and validation fixes", () => {
  let db: TestDb;
  let pm: typeof import("../src/server/api/pm");
  let lib: typeof import("../src/lib/pm");
  let today = "";
  let lastMonday = "";
  const u: Record<"admin" | "mgr" | "mgr2" | "pe1" | "pe2" | "staff" | "dh" | "op", SessionUser> = {} as never;
  let customerId = 0;

  const newProject = async (name: string, extra: Record<string, unknown> = {}) =>
    ok(await call(pm.createProject({ name, partyId: customerId, managerId: u.pe1.id, ...extra }, u.mgr))) as { id: number; code: string };

  before(async () => {
    db = await setupPrismaTestDb();
    pm = await import("../src/server/api/pm");
    lib = await import("../src/lib/pm");
    today = (await import("../src/lib/format")).todayISO();
    lastMonday = lib.addDaysIso(lib.weekStartIso(today), -7);
    const roles: [keyof typeof u, Role][] = [
      ["admin", "ADMIN"], ["mgr", "MANAGER"], ["mgr2", "MANAGER"], ["pe1", "PROJECT_ENGINEER"], ["pe2", "PROJECT_ENGINEER"],
      ["staff", "STAFF"], ["dh", "DEPARTMENT_HEAD"], ["op", "OPERATOR"],
    ];
    for (const [key, role] of roles) {
      const row = await db.prisma.user.create({ data: { email: `${key}@pm-review.test`, name: `Review ${key}`, passwordHash: "unused", role } });
      u[key] = { id: row.id, email: row.email, name: row.name, role };
    }
    customerId = (await db.prisma.party.create({ data: { code: "C-R1", name: "Review Pumps", type: "CUSTOMER" } })).id;
  });

  after(async () => {
    await db?.cleanup();
  });

  it("hides each person's labour cost from viewers who can't manage the project", async () => {
    const p = await newProject("Rate privacy");
    ok(await call(pm.projectAction(p.id, "start", {}, u.pe1)));
    ok(await call(pm.addMember({ projectId: p.id, userId: u.staff.id, costRatePerHour: 400 }, u.pe1)));
    const entry = ok(await call(pm.createTimesheet({ projectId: p.id, date: lastMonday, hours: 5 }, u.staff)));
    ok(await call(pm.submitWeek({ weekStart: lastMonday }, u.staff)));
    ok(await call(pm.approveTimesheets({ ids: [entry.id] }, u.pe1)));

    const staffView = await pm.getProjectDetail(p.id, u.staff);
    assert.ok(staffView);
    const own = staffView.labour.find((l) => l.userId === u.staff.id);
    assert.equal(own?.approvedHours, 5);
    assert.equal(own?.cost, null, "cost / hours would reveal the cost rate");
    assert.equal(own?.rate, null);
    const managerView = await pm.getProjectDetail(p.id, u.pe1);
    assert.equal(managerView?.labour.find((l) => l.userId === u.staff.id)?.cost, 2000);
    // The project total stays visible for budget vs actual.
    assert.equal(staffView.actual.labour, 2000);
  });

  it("costs hours booked while no cost rate was set at the rate set later", async () => {
    const p = await newProject("Late rate");
    ok(await call(pm.projectAction(p.id, "start", {}, u.pe1)));
    const manager = await db.prisma.projectMember.findFirstOrThrow({ where: { projectId: p.id, userId: u.pe1.id } });
    assert.equal(Number(manager.costRatePerHour), 0, "the manager joins the team without a rate");
    // The manager books hours before anyone sets a rate.
    const e1 = ok(await call(pm.createTimesheet({ projectId: p.id, date: lastMonday, hours: 4 }, u.pe1)));
    const e2 = ok(await call(pm.createTimesheet({ projectId: p.id, date: lib.addDaysIso(lastMonday, 1), hours: 2 }, u.pe1)));
    ok(await call(pm.submitWeek({ weekStart: lastMonday }, u.pe1)));
    // Admin / Manager set the rate afterwards; the pending entries take it.
    ok(await call(pm.updateMember(manager.id, { costRatePerHour: 650 }, u.mgr)));
    const queue = await pm.approvalQueue(u.mgr);
    assert.equal(queue.find((g) => g.projectId === p.id)?.cost, 6 * 650, "the approver sees the real cost");
    ok(await call(pm.approveTimesheets({ ids: [e1.id, e2.id] }, u.mgr)));
    const costs = await pm.projectCosts([{ id: p.id, code: p.code }]);
    assert.equal(costs.actuals.get(p.id)!.labour, 6 * 650);
    assert.equal(costs.actuals.get(p.id)!.uncostedHours, 0);
    // A rate change never re-costs approved hours.
    ok(await call(pm.updateMember(manager.id, { costRatePerHour: 900 }, u.mgr)));
    assert.equal((await pm.projectCosts([{ id: p.id, code: p.code }])).actuals.get(p.id)!.labour, 6 * 650);

    // Hours approved while the rate is still not set are flagged as uncosted.
    const p2 = await newProject("No rate at all");
    ok(await call(pm.projectAction(p2.id, "start", {}, u.pe1)));
    ok(await call(pm.addMember({ projectId: p2.id, userId: u.dh.id }, u.pe1)));
    const e3 = ok(await call(pm.createTimesheet({ projectId: p2.id, date: lib.addDaysIso(lastMonday, 2), hours: 3 }, u.dh)));
    ok(await call(pm.submitWeek({ weekStart: lastMonday }, u.dh)));
    ok(await call(pm.approveTimesheets({ ids: [e3.id] }, u.pe1)));
    const a2 = (await pm.projectCosts([{ id: p2.id, code: p2.code }])).actuals.get(p2.id)!;
    assert.deepEqual([a2.labour, a2.approvedHours, a2.uncostedHours], [0, 3, 3]);
  });

  it("stamps the start date when a project put on hold during planning is resumed", async () => {
    const p = await newProject("Held in planning");
    ok(await call(pm.projectAction(p.id, "hold", { reason: "Waiting for the purchase order" }, u.pe1)));
    ok(await call(pm.projectAction(p.id, "resume", {}, u.pe1)));
    const row = await db.prisma.project.findUniqueOrThrow({ where: { id: p.id } });
    assert.equal(row.status, "ACTIVE");
    assert.equal(lib.isoOf(row.startDate), today, "an active project has a start date");
  });

  it("keeps the cancel reason when the description is already long", async () => {
    const p = await newProject("Long scope", { description: "S".repeat(4000) });
    ok(await call(pm.projectAction(p.id, "cancel", { reason: "Customer withdrew the enquiry" }, u.pe1)));
    const row = await db.prisma.project.findUniqueOrThrow({ where: { id: p.id } });
    assert.ok((row.description ?? "").length <= 4000, "the description stays within its limit");
    assert.match(row.description ?? "", /Cancelled on .*: Customer withdrew the enquiry$/);
  });

  it("rejects non-numeric and negative cells on the weekly grid instead of dropping the row", async () => {
    const p = await newProject("Grid validation");
    ok(await call(pm.projectAction(p.id, "start", {}, u.pe1)));
    ok(await call(pm.addMember({ projectId: p.id, userId: u.op.id, costRatePerHour: 300 }, u.pe1)));
    ok(await call(pm.saveWeek({ weekStart: lastMonday, rows: [{ projectId: p.id, hours: [8, 8] }] }, u.op)));
    assert.equal(await db.prisma.timesheet.count({ where: { userId: u.op.id } }), 2);
    rejected(await call(pm.saveWeek({ weekStart: lastMonday, rows: [{ projectId: p.id, hours: ["8h", 0] }] }, u.op)), 422, /Row 1, Mon: enter the hours as a number/);
    assert.equal(await db.prisma.timesheet.count({ where: { userId: u.op.id } }), 2, "a bad cell does not delete the saved hours");
    rejected(await call(pm.saveWeek({
      weekStart: lastMonday,
      rows: [{ projectId: p.id, hours: [10, 8] }, { projectId: p.id, hours: [-4, 0] }],
    }, u.op)), 422, /Row 2, Mon: hours can't be negative/);
  });

  it("refuses to complete a project while hours are still in draft", async () => {
    const p = await newProject("Draft hours at completion");
    ok(await call(pm.projectAction(p.id, "start", {}, u.pe1)));
    ok(await call(pm.addMember({ projectId: p.id, userId: u.staff.id, costRatePerHour: 250 }, u.pe1)));
    const entry = ok(await call(pm.createTimesheet({ projectId: p.id, date: lib.addDaysIso(lastMonday, 3), hours: 2 }, u.staff)));
    rejected(await call(pm.projectAction(p.id, "complete", {}, u.pe1)), 409, /not submitted yet/);
    ok(await call(pm.deleteTimesheet(entry.id, u.staff)));
    ok(await call(pm.projectAction(p.id, "complete", {}, u.pe1)));
  });

  it("lets assignees move their task but leaves cancelling and restoring to the task editors", async () => {
    const p = await newProject("Assignee rights");
    ok(await call(pm.projectAction(p.id, "start", {}, u.pe1)));
    ok(await call(pm.addMember({ projectId: p.id, userId: u.staff.id }, u.pe1)));
    const task = ok(await call(pm.createTask({ projectId: p.id, title: "Measure the bay", assigneeId: u.staff.id }, u.pe1)));
    ok(await call(pm.setTaskStatus(task.id, { status: "IN_PROGRESS" }, u.staff)));
    rejected(await call(pm.setTaskStatus(task.id, { status: "CANCELLED" }, u.staff)), 403, /cancel/i);
    ok(await call(pm.setTaskStatus(task.id, { status: "CANCELLED" }, u.pe1)));
    rejected(await call(pm.setTaskStatus(task.id, { status: "TODO" }, u.staff)), 403);
    ok(await call(pm.setTaskStatus(task.id, { status: "TODO" }, u.pe1)));
    const [row] = await pm.listTaskRows(u.staff, { id: task.id });
    assert.deepEqual([row.canUpdateStatus, row.canEdit, row.canCancel], [true, false, false]);
    const [mine] = await pm.listTaskRows(u.pe1, { id: task.id });
    assert.equal(mine.canCancel, true);
  });

  it("costs a legacy entry without a rate at the member's rate when it is approved", async () => {
    const p = await newProject("Legacy entry");
    ok(await call(pm.projectAction(p.id, "start", {}, u.pe1)));
    ok(await call(pm.addMember({ projectId: p.id, userId: u.staff.id, costRatePerHour: 450 }, u.pe1)));
    const day = lib.addDaysIso(lastMonday, 5);
    const entry = ok(await call(pm.createTimesheet({ projectId: p.id, date: day, hours: 2 }, u.staff)));
    await db.prisma.timesheet.update({ where: { id: entry.id }, data: { costRate: null } }); // booked before rates were copied
    ok(await call(pm.submitWeek({ weekStart: lastMonday }, u.staff)));
    assert.equal((await pm.approvalQueue(u.pe1)).find((g) => g.projectId === p.id)?.cost, 900);
    ok(await call(pm.approveTimesheets({ ids: [entry.id] }, u.pe1)));
    assert.equal(Number((await db.prisma.timesheet.findUniqueOrThrow({ where: { id: entry.id } })).costRate), 450);
    assert.equal((await pm.projectCosts([{ id: p.id, code: p.code }])).actuals.get(p.id)!.labour, 900);
  });

  it("keeps the link pickers with the project's managers, validates action input and finds longer dependency loops", async () => {
    const p = await newProject("Pickers and chains");
    ok(await call(pm.projectAction(p.id, "start", {}, u.pe1)));
    const forbidden = (e: unknown) => (e as { status?: number }).status === 403;
    await assert.rejects(pm.jobcardCandidates(p.id, u.pe2), forbidden, "another engineer can't browse jobcards to link");
    await assert.rejects(pm.expenseCandidates(p.id, u.staff), forbidden, "an expense reader who doesn't manage the project can't either");
    assert.ok(Array.isArray(await pm.jobcardCandidates(p.id, u.pe1)));
    rejected(await call(pm.projectAction(p.id, "hold", { reason: "x".repeat(501) }, u.pe1)), 400, /reason/);
    rejected(await call(pm.projectAction(p.id, "hold", { reason: { text: "nested" } }, u.pe1)), 400, /reason/);

    const a = ok(await call(pm.createTask({ projectId: p.id, title: "Cut" }, u.pe1)));
    const b = ok(await call(pm.createTask({ projectId: p.id, title: "Weld", dependsOnId: a.id }, u.pe1)));
    const c = ok(await call(pm.createTask({ projectId: p.id, title: "Paint", dependsOnId: b.id }, u.pe1)));
    rejected(await call(pm.updateTask(a.id, { dependsOnId: c.id }, u.pe1)), 422, /loop/);
    ok(await call(pm.updateTask(c.id, { dependsOnId: a.id }, u.pe1)));
  });

  it("moves an entry to the phase of its new task and sends a manager's own hours to the other approvers", async () => {
    const p = await newProject("Phase follows task", { managerId: u.mgr.id });
    ok(await call(pm.projectAction(p.id, "start", {}, u.mgr)));
    const a = ok(await call(pm.createPhase({ projectId: p.id, name: "Design" }, u.mgr)));
    const b = ok(await call(pm.createPhase({ projectId: p.id, name: "Build" }, u.mgr)));
    const ta = ok(await call(pm.createTask({ projectId: p.id, phaseId: a.id, title: "Drawing" }, u.mgr)));
    const tb = ok(await call(pm.createTask({ projectId: p.id, phaseId: b.id, title: "Weld frame" }, u.mgr)));
    const entry = ok(await call(pm.createTimesheet({ projectId: p.id, taskId: ta.id, date: lib.addDaysIso(lastMonday, 4), hours: 3 }, u.mgr)));
    ok(await call(pm.updateTimesheet(entry.id, { taskId: tb.id }, u.mgr)));
    const moved = await db.prisma.timesheet.findUniqueOrThrow({ where: { id: entry.id } });
    assert.deepEqual([moved.taskId, moved.phaseId], [tb.id, b.id]);

    ok(await call(pm.submitWeek({ weekStart: lastMonday }, u.mgr)));
    const asked = await db.prisma.notification.findMany({ where: { type: "APPROVAL", title: { contains: `${u.mgr.name} · ${p.code}` } } });
    const to = asked.map((n) => n.userId).sort();
    assert.ok(!to.includes(u.mgr.id), "the submitter can't approve their own hours");
    assert.deepEqual(to, [u.admin.id, u.mgr2.id].sort());
  });
});
