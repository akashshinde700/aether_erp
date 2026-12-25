import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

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

describe("project management: projects, phases, tasks, timesheets and job costing", () => {
  let db: TestDb;
  let pm: typeof import("../src/server/api/pm");
  let lib: typeof import("../src/lib/pm");
  let rbac: typeof import("../src/server/api/rbac");
  let today = "";
  const u: Record<"admin" | "mgr" | "pe1" | "pe2" | "staff" | "dh" | "op" | "vendor", SessionUser> = {} as never;
  let customerId = 0;
  let otherCustomerId = 0;
  let supplierId = 0;
  let projectA = 0; // pe1 manages: phases, tasks, timesheets
  let codeA = "";

  before(async () => {
    db = await setupPrismaTestDb();
    pm = await import("../src/server/api/pm");
    lib = await import("../src/lib/pm");
    rbac = await import("../src/server/api/rbac");
    today = (await import("../src/lib/format")).todayISO();
    const roles: [keyof typeof u, Role][] = [
      ["admin", "ADMIN"], ["mgr", "MANAGER"], ["pe1", "PROJECT_ENGINEER"], ["pe2", "PROJECT_ENGINEER"],
      ["staff", "STAFF"], ["dh", "DEPARTMENT_HEAD"], ["op", "OPERATOR"], ["vendor", "VENDOR"],
    ];
    for (const [key, role] of roles) {
      const row = await db.prisma.user.create({ data: { email: `${key}@pm.test`, name: `PM ${key}`, passwordHash: "unused", role } });
      u[key] = { id: row.id, email: row.email, name: row.name, role };
    }
    customerId = (await db.prisma.party.create({ data: { code: "C-T1", name: "Test Pumps Pvt Ltd", type: "CUSTOMER" } })).id;
    otherCustomerId = (await db.prisma.party.create({ data: { code: "C-T2", name: "Other Valves", type: "CUSTOMER" } })).id;
    supplierId = (await db.prisma.party.create({ data: { code: "S-T1", name: "Steel Supplier", type: "SUPPLIER" } })).id;
  });

  after(async () => {
    await db?.cleanup();
  });

  it("guards the routes by module and role", () => {
    const status = (method: "GET" | "POST" | "PUT" | "DELETE", segments: string[], user: SessionUser) =>
      rbac.authorizeRoute(method, segments, user)?.status ?? 200;
    assert.equal(status("GET", ["pm-projects"], u.staff), 200, "staff can read projects");
    assert.equal(status("POST", ["pm-projects"], u.staff), 403, "staff cannot create projects");
    assert.equal(status("POST", ["pm-projects"], u.pe1), 200);
    assert.equal(status("GET", ["pm-projects"], u.op), 403, "operators have no project access");
    assert.equal(status("GET", ["pm-projects"], u.vendor), 403);
    assert.equal(status("POST", ["timesheets"], u.op), 200, "operators book their own hours");
    assert.equal(status("POST", ["timesheets", "week"], u.op), 200);
    assert.equal(status("GET", ["timesheets"], u.vendor), 403);
    assert.equal(status("POST", ["timesheets", "approve"], u.vendor), 403);
    assert.equal(status("POST", ["pm-tasks", "7", "status"], u.staff), 200, "assignees move their task with read access");
    assert.equal(status("POST", ["pm-tasks", "7", "status"], u.op), 403);
    assert.equal(status("PUT", ["pm-tasks", "7"], u.staff), 403);
    assert.equal(status("DELETE", ["pm-phases", "7"], u.dh), 403);
    assert.equal(status("POST", ["pm-projects", "7", "complete"], u.pe1), 200);
    assert.equal(status("POST", ["pm-projects", "7", "explode"], u.admin), 404, "undeclared routes are unknown");
    assert.equal(status("GET", ["pm-projects", "7", "jobcard-candidates"], u.staff), 403);
    assert.equal(status("GET", ["timesheets", "approvals"], u.dh), 200);
  });

  it("creates projects with validation, sales-order defaults, manager membership and row-level rights", async () => {
    const { prisma } = db;
    const so = await prisma.salesOrder.create({
      data: { number: "SO-T-00001", date: new Date(), partyId: customerId, status: "CONFIRMED", subtotal: 150000, total: 177000 },
    });
    const created = ok(await call(pm.createProject({
      name: "Flange line retrofit", salesOrderId: so.id, managerId: u.pe1.id, budgetMaterial: 20000, budgetLabour: "10,000",
      budgetOther: 2000, startDate: "2026-12-01", endDate: "2027-03-31", priority: "HIGH",
    }, u.admin)));
    assert.match(created.code, /^PRJ-\d{2}-00001$/);
    projectA = created.id;
    codeA = created.code;
    const p = await prisma.project.findUniqueOrThrow({ where: { id: projectA }, include: { members: true } });
    assert.equal(p.partyId, customerId, "the customer comes from the sales order");
    assert.equal(Number(p.contractValue), 150000, "contract value defaults to the order's taxable value");
    assert.equal(Number(p.budgetLabour), 10000);
    assert.equal(p.status, "PLANNING");
    assert.equal(p.createdById, u.admin.id);
    assert.deepEqual(p.members.map((m) => [m.userId, m.role, Number(m.costRatePerHour)]), [[u.pe1.id, "Project manager", 0]]);
    assert.ok(await prisma.notification.findFirst({ where: { userId: u.pe1.id, title: { contains: codeA } } }), "the manager is told");
    assert.ok(await prisma.auditLog.findFirst({ where: { entity: "Project", entityId: projectA, action: "CREATE" } }));

    rejected(await call(pm.createProject({ name: "Bad dates", startDate: "2026-12-10", endDate: "2026-12-01" }, u.admin)), 422, /end date/i);
    rejected(await call(pm.createProject({ name: "Staff manager", managerId: u.staff.id }, u.admin)), 422, /can't manage projects/);
    rejected(await call(pm.createProject({ name: "Supplier project", partyId: supplierId }, u.admin)), 422, /supplier/);
    rejected(await call(pm.createProject({ name: "Wrong customer", partyId: otherCustomerId, salesOrderId: so.id }, u.admin)), 422, /belongs to/);
    rejected(await call(pm.createProject({ name: "x" }, u.admin)), 422);
    rejected(await call(pm.createProject({ name: "Negative budget", budgetMaterial: -5 }, u.admin)), 400);
    rejected(await call(pm.createProject({ name: "Bad date", startDate: "31/12/2026" }, u.admin)), 400);

    const own = ok(await call(pm.createProject({ name: "PE2 fixture project" }, u.pe2)));
    assert.match(own.code, /-00002$/);
    assert.equal((await prisma.project.findUniqueOrThrow({ where: { id: own.id } })).managerId, u.pe2.id, "a project engineer manages what they create");

    rejected(await call(pm.updateProject(projectA, { name: "Taken over" }, u.pe2)), 403, /project manager/);
    ok(await call(pm.updateProject(projectA, { location: "Bay 3" }, u.pe1)));
    ok(await call(pm.updateProject(projectA, { budgetOther: 2500 }, u.mgr)));
    rejected(await call(pm.updateProject(projectA, { status: "COMPLETED" }, u.admin)), 400, /project actions/);
    rejected(await call(pm.updateProject(projectA, { endDate: "2026-11-01" }, u.admin)), 422, /before the start/);
    const after = await prisma.project.findUniqueOrThrow({ where: { id: projectA } });
    assert.equal(after.location, "Bay 3");
    assert.equal(Number(after.budgetOther), 2500);
    assert.equal(after.name, "Flange line retrofit");

    // Changing the manager adds them to the team; the old manager stays a member.
    ok(await call(pm.updateProject(own.id, { managerId: u.pe1.id }, u.mgr)));
    const team = await prisma.projectMember.findMany({ where: { projectId: own.id }, orderBy: { id: "asc" } });
    assert.deepEqual(team.map((m) => m.userId), [u.pe2.id, u.pe1.id]);
  });

  it("derives progress from planned hours, counts, manual values and phase weights", () => {
    const t = (status: string, plannedHours: number | null, phaseId: number | null = null) => ({ status, plannedHours, phaseId });
    const byHours = lib.derivedProgress([t("DONE", 6), t("TODO", 4), t("CANCELLED", 50)]);
    assert.deepEqual([byHours.pct, byHours.basis, byHours.totalHours], [60, "hours", 10], "cancelled tasks don't count");
    const byCount = lib.derivedProgress([t("DONE", null), t("TODO", null), t("IN_PROGRESS", 0)]);
    assert.deepEqual([byCount.pct, byCount.basis], [33, "count"]);
    assert.deepEqual([lib.derivedProgress([]).pct, lib.derivedProgress([]).basis], [0, "none"]);
    assert.equal(lib.phaseProgress({ status: "IN_PROGRESS", progressPct: 30 }, [t("DONE", 5)]).pct, 30, "a manual percentage wins");
    assert.equal(lib.phaseProgress({ status: "IN_PROGRESS", progressPct: 30 }, [t("DONE", 5)]).basis, "manual");
    assert.equal(lib.phaseProgress({ status: "COMPLETED", progressPct: 30 }, [t("TODO", 5)]).pct, 100, "a completed phase is 100 %");
    const phases = [{ id: 1, status: "IN_PROGRESS", progressPct: null }, { id: 2, status: "NOT_STARTED", progressPct: null }];
    // Phase 1: 10 h all done (100 %), phase 2: 30 h not started (0 %) → weighted 25 %.
    assert.equal(lib.projectProgress("ACTIVE", phases, [t("DONE", 4, 1), t("DONE", 6, 1), t("TODO", 30, 2)]), 25);
    // A phase without hours weighs like an average phase: (100·10 + 0·10) / 20.
    assert.equal(lib.projectProgress("ACTIVE", phases, [t("DONE", 10, 1), t("TODO", null, 2)]), 50);
    // Tasks without a phase form their own bucket.
    assert.equal(lib.projectProgress("ACTIVE", [], [t("DONE", 2), t("TODO", 6)]), 25);
    assert.equal(lib.projectProgress("COMPLETED", phases, [t("TODO", 30, 2)]), 100);
    assert.equal(lib.projectProgress("ACTIVE", [], []), 0);
    assert.equal(lib.weekStartIso("2026-12-24"), "2026-12-21", "weeks start on Monday");
    assert.equal(lib.weekStartIso("2026-12-27"), "2026-12-21", "Sunday belongs to the week before");
    assert.deepEqual(lib.weekDaysIso("2026-12-28").slice(-2), ["2027-01-02", "2027-01-03"]);
    assert.equal(lib.hoursError(0.25), null);
    assert.match(lib.hoursError(0.2) ?? "", /at least 0.25/);
    assert.match(lib.hoursError(24.5) ?? "", /more than 24/);
    assert.equal(lib.healthLabel([], "ACTIVE"), "On track");
    assert.equal(lib.healthLabel([], "ON_HOLD"), "On hold", "a paused project is not reported as on track");
    assert.equal(lib.healthLabel(["Over budget by ₹10.00", "End date 1 Dec 2026 has passed"], "ON_HOLD"), "Late · over budget");
    assert.equal(lib.healthLabel(["Over budget by ₹10.00"], "COMPLETED"), "Completed", "closed projects show their status");
  });

  it("enforces phase and task rules: team assignees, dependencies, assignee status moves, phase completion", async () => {
    const { prisma } = db;
    ok(await call(pm.projectAction(projectA, "start", {}, u.pe1)));
    const design = ok(await call(pm.createPhase({ projectId: projectA, name: "Design", startDate: "2026-12-01", endDate: "2026-12-15" }, u.pe1)));
    const machining = ok(await call(pm.createPhase({ projectId: projectA, name: "Machining", startDate: "2026-12-16", endDate: "2027-02-28" }, u.pe1)));
    rejected(await call(pm.createPhase({ projectId: projectA, name: "Hijack" }, u.pe2)), 403);
    rejected(await call(pm.createPhase({ projectId: projectA, name: "Backwards", startDate: "2026-12-10", endDate: "2026-12-01" }, u.pe1)), 422);
    const seq = await prisma.projectPhase.findMany({ where: { projectId: projectA }, orderBy: { sequence: "asc" } });
    assert.deepEqual(seq.map((p) => p.name), ["Design", "Machining"]);

    // Assignees must be on the team and able to see tasks.
    rejected(await call(pm.createTask({ projectId: projectA, phaseId: design.id, title: "Fixture drawing", assigneeId: u.staff.id }, u.pe1)), 422, /isn't on the project team/);
    ok(await call(pm.addMember({ projectId: projectA, userId: u.staff.id, role: "Design engineer", costRatePerHour: 400, billRatePerHour: 900 }, u.pe1)));
    ok(await call(pm.addMember({ projectId: projectA, userId: u.op.id, role: "Machinist", costRatePerHour: 300 }, u.pe1)));
    rejected(await call(pm.addMember({ projectId: projectA, userId: u.staff.id }, u.pe1)), 409, /already on the team/);
    rejected(await call(pm.addMember({ projectId: projectA, userId: u.dh.id }, u.staff)), 403);
    rejected(await call(pm.createTask({ projectId: projectA, title: "Operator task", assigneeId: u.op.id }, u.pe1)), 422, /can't see project tasks/);

    const t1 = ok(await call(pm.createTask({ projectId: projectA, phaseId: design.id, title: "Fixture drawing", assigneeId: u.staff.id, plannedHours: 6, dueDate: "2026-12-10" }, u.pe1)));
    const t2 = ok(await call(pm.createTask({ projectId: projectA, phaseId: design.id, title: "Drawing review", plannedHours: 4, dependsOnId: t1.id }, u.pe1)));
    const t3 = ok(await call(pm.createTask({ projectId: projectA, phaseId: machining.id, title: "Machine fixture plates", plannedHours: 30, assigneeId: u.staff.id }, u.pe1)));
    assert.ok(await prisma.notification.findFirst({ where: { userId: u.staff.id, title: { contains: "Fixture drawing" } } }), "the assignee is notified");
    rejected(await call(pm.createTask({ projectId: projectA, title: "Wrong phase", phaseId: 999999 }, u.pe1)), 422);
    rejected(await call(pm.createTask({ projectId: projectA, title: "Bad hours", plannedHours: -1 }, u.pe1)), 422);
    rejected(await call(pm.createTask({ projectId: projectA, title: "Staff can't add" }, u.staff)), 403, /project manager or a team member/);

    // Finish-to-start dependency and loop prevention.
    rejected(await call(pm.setTaskStatus(t2.id, { status: "IN_PROGRESS" }, u.pe1)), 409, /waits for "Fixture drawing"/);
    rejected(await call(pm.updateTask(t1.id, { dependsOnId: t2.id }, u.pe1)), 422, /loop/);
    rejected(await call(pm.updateTask(t1.id, { dependsOnId: t1.id }, u.pe1)), 422, /itself/);

    // The assignee moves their own task with read access; others without edit rights cannot.
    ok(await call(pm.setTaskStatus(t1.id, { status: "IN_PROGRESS" }, u.staff)));
    assert.equal((await prisma.projectPhase.findUniqueOrThrow({ where: { id: design.id } })).status, "IN_PROGRESS", "starting a task starts its phase");
    rejected(await call(pm.setTaskStatus(t1.id, { status: "DONE" }, u.dh)), 403, /assignee/);
    rejected(await call(pm.setTaskStatus(t1.id, { status: "WHATEVER" }, u.staff)), 400);
    ok(await call(pm.setTaskStatus(t1.id, { status: "BLOCKED" }, u.staff)));
    rejected(await call(pm.setTaskStatus(t1.id, { status: "DONE" }, u.staff)), 409, /Unblock/);
    ok(await call(pm.setTaskStatus(t1.id, { status: "IN_PROGRESS" }, u.staff)));
    ok(await call(pm.setTaskStatus(t1.id, { status: "DONE" }, u.staff)));
    const done = await prisma.projectTask.findUniqueOrThrow({ where: { id: t1.id } });
    assert.ok(done.completedAt, "done tasks are stamped");

    // Progress: design 6 of 10 h done, machining 0 of 30 h → (60·10 + 0·30) / 40 = 15 %.
    let detail = await pm.getProjectDetail(projectA, u.pe1);
    assert.ok(detail);
    assert.deepEqual(detail.phases.map((p) => [p.name, p.progress, p.basis]), [["Design", 60, "hours"], ["Machining", 0, "hours"]]);
    assert.equal(detail.progress, 15);
    assert.equal(detail.tasks.find((t) => t.id === t1.id)?.overdue, false, "done tasks are never overdue");

    // A phase completes only when its tasks are closed; closed phases take no new open tasks.
    rejected(await call(pm.phaseAction(design.id, "complete", u.pe1)), 409, /still open/);
    ok(await call(pm.setTaskStatus(t2.id, { status: "DONE" }, u.pe1)));
    ok(await call(pm.phaseAction(design.id, "complete", u.pe1)));
    rejected(await call(pm.phaseAction(design.id, "complete", u.pe1)), 409);
    rejected(await call(pm.createTask({ projectId: projectA, phaseId: design.id, title: "Late addition" }, u.pe1)), 409, /reopen the phase/);
    rejected(await call(pm.setTaskStatus(t2.id, { status: "IN_PROGRESS" }, u.pe1)), 409, /reopen the phase/);
    rejected(await call(pm.deletePhase(design.id, u.pe1)), 409, /still has 2 tasks/);

    // Manual phase progress overrides; overdue open tasks are flagged.
    ok(await call(pm.updatePhase(machining.id, { progressPct: 40 }, u.pe1)));
    rejected(await call(pm.updatePhase(machining.id, { progressPct: 140 }, u.pe1)), 422);
    ok(await call(pm.updateTask(t3.id, { dueDate: lib.addDaysIso(today, -2), startDate: lib.addDaysIso(today, -9) }, u.pe1)));
    detail = await pm.getProjectDetail(projectA, u.pe1);
    assert.ok(detail);
    assert.deepEqual(detail.phases.map((p) => [p.progress, p.basis]), [[100, "completed"], [40, "manual"]]);
    assert.equal(detail.progress, Math.round((100 * 10 + 40 * 30) / 40));
    assert.equal(detail.tasks.find((t) => t.id === t3.id)?.overdue, true);
    ok(await call(pm.updatePhase(machining.id, { progressPct: null }, u.pe1)));

    // Task list rights: the assignee may move, not edit; the manager may do both.
    const staffRows = await pm.listTaskRows(u.staff, { projectId: projectA });
    const staffT3 = staffRows.find((r) => r.id === t3.id);
    assert.deepEqual([staffT3?.canUpdateStatus, staffT3?.canEdit], [true, false]);
    const dhT3 = (await pm.listTaskRows(u.dh, { id: t3.id }))[0];
    assert.deepEqual([dhT3.canUpdateStatus, dhT3.canEdit], [false, false]);

    // A removable member must not own open tasks; the manager can't be removed.
    const staffMember = await prisma.projectMember.findFirstOrThrow({ where: { projectId: projectA, userId: u.staff.id } });
    rejected(await call(pm.removeMember(staffMember.id, u.pe1)), 409, /open task/);
    const pe1Member = await prisma.projectMember.findFirstOrThrow({ where: { projectId: projectA, userId: u.pe1.id } });
    rejected(await call(pm.removeMember(pe1Member.id, u.pe1)), 409, /project manager/);
  });

  it("books hours with caps, membership and the weekly grid; submits, approves and rejects with the right people", async () => {
    const { prisma } = db;
    const lastMonday = lib.addDaysIso(lib.weekStartIso(today), -7);
    const lastWeek = lib.weekDaysIso(lastMonday);
    const twoWeeksAgo = lib.addDaysIso(lastMonday, -7);
    const threeWeeksAgo = lib.addDaysIso(lastMonday, -14);
    const t3 = await prisma.projectTask.findFirstOrThrow({ where: { projectId: projectA, title: "Machine fixture plates" } });
    const machining = t3.phaseId;

    // Per-entry and per-day caps, dates and membership.
    rejected(await call(pm.createTimesheet({ projectId: projectA, date: threeWeeksAgo, hours: 0.2 }, u.staff)), 422, /at least 0.25/);
    rejected(await call(pm.createTimesheet({ projectId: projectA, date: threeWeeksAgo, hours: 24.5 }, u.staff)), 422, /more than 24/);
    rejected(await call(pm.createTimesheet({ projectId: projectA, date: lib.addDaysIso(today, 1), hours: 2 }, u.staff)), 422, /future/);
    rejected(await call(pm.createTimesheet({ projectId: projectA, date: threeWeeksAgo, hours: 2 }, u.dh)), 422, /isn't on the team/);
    rejected(await call(pm.createTimesheet({ projectId: projectA, date: threeWeeksAgo, hours: 2, userId: u.pe1.id }, u.staff)), 403, /own hours/);
    rejected(await call(pm.createTimesheet({ projectId: projectA, date: threeWeeksAgo }, u.staff)), 422, /enter the hours/);
    const first = ok(await call(pm.createTimesheet({ projectId: projectA, taskId: t3.id, date: threeWeeksAgo, hours: 20, billable: true, notes: "Rough machining" }, u.staff)));
    rejected(await call(pm.createTimesheet({ projectId: projectA, date: threeWeeksAgo, hours: 5 }, u.staff)), 422, /at most 24 hours per person per day/);
    ok(await call(pm.createTimesheet({ projectId: projectA, date: threeWeeksAgo, hours: 4 }, u.staff)));
    const firstRow = await prisma.timesheet.findUniqueOrThrow({ where: { id: first.id } });
    assert.equal(firstRow.phaseId, machining, "the phase follows the task");
    assert.equal(Number(firstRow.costRate), 400, "the member's cost rate is copied onto the entry");
    assert.equal(firstRow.status, "DRAFT");
    rejected(await call(pm.updateTimesheet(first.id, { hours: 21 }, u.staff)), 422, /per person per day/);
    rejected(await call(pm.updateTimesheet(first.id, { hours: 1 }, u.op)), 403);
    // Admin / Manager may keep someone else's timesheet.
    const onBehalf = ok(await call(pm.createTimesheet({ projectId: projectA, date: twoWeeksAgo, hours: 3, userId: u.op.id }, u.mgr)));
    assert.equal((await prisma.timesheet.findUniqueOrThrow({ where: { id: onBehalf.id } })).userId, u.op.id);
    assert.equal(Number((await prisma.timesheet.findUniqueOrThrow({ where: { id: onBehalf.id } })).costRate), 300);

    // Weekly grid: create, then reconcile in place (entries keep their ids and cost rate).
    const grid = (hours: (number | string)[], extra: Record<string, unknown> = {}) => ({
      weekStart: lastMonday, rows: [{ projectId: projectA, taskId: t3.id, billable: false, notes: "Fixture plates", hours, ...extra }],
    });
    rejected(await call(pm.saveWeek({ weekStart: lib.addDaysIso(lastMonday, 1), rows: [] }, u.staff)), 400, /Monday/);
    rejected(await call(pm.saveWeek(grid([0.1, 0, 0, 0, 0, 0, 0]), u.staff)), 422, /Row 1, Mon: Book at least/);
    rejected(await call(pm.saveWeek({
      weekStart: lastMonday,
      rows: [{ projectId: projectA, hours: [20] }, { projectId: projectA, taskId: t3.id, hours: [5] }],
    }, u.staff)), 422, /at most 24 hours per person per day/);
    rejected(await call(pm.saveWeek({ weekStart: lastMonday, rows: [{ hours: [2] }] }, u.staff)), 422, /select the project/);
    const saved = ok(await call(pm.saveWeek(grid([8, 8, 8, 8, 8, 0, 0]), u.staff)));
    assert.deepEqual([saved.created, saved.updated, saved.deleted, saved.draftHours], [5, 0, 0, 40]);
    const before = await prisma.timesheet.findMany({ where: { userId: u.staff.id, date: { gte: new Date(`${lastMonday}T00:00:00Z`) } }, orderBy: { date: "asc" } });
    ok(await call(pm.updateMember((await prisma.projectMember.findFirstOrThrow({ where: { projectId: projectA, userId: u.staff.id } })).id, { costRatePerHour: 500 }, u.pe1)));
    const resaved = ok(await call(pm.saveWeek(grid([8, 8, 8, 8, "4", 2, ""]), u.staff)));
    assert.deepEqual([resaved.created, resaved.updated, resaved.deleted, resaved.draftHours], [1, 1, 0, 38]);
    const afterSave = await prisma.timesheet.findMany({ where: { userId: u.staff.id, date: { gte: new Date(`${lastMonday}T00:00:00Z`) } }, orderBy: { date: "asc" } });
    assert.deepEqual(afterSave.slice(0, 5).map((e) => e.id), before.map((e) => e.id), "existing cells are updated in place");
    assert.deepEqual(afterSave.map((e) => Number(e.costRate)), [400, 400, 400, 400, 400, 500], "booked entries keep their rate; new ones use the new rate");
    assert.deepEqual(afterSave.map((e) => Number(e.hours)), [8, 8, 8, 8, 4, 2]);
    const week = await pm.loadWeek(u.staff, lastWeek[3]);
    assert.equal(week.weekStart, lastMonday);
    assert.deepEqual(week.byDay, [8, 8, 8, 8, 4, 2, 0]);
    assert.equal(week.total, 38);

    // Submit locks the week; recall unlocks it.
    rejected(await call(pm.submitWeek({ weekStart: lib.addDaysIso(lastMonday, -28) }, u.staff)), 409, /no draft hours/);
    const submitted = ok(await call(pm.submitWeek({ weekStart: lastMonday }, u.staff)));
    assert.deepEqual([submitted.submitted, submitted.hours], [6, 38]);
    assert.ok(await prisma.notification.findFirst({ where: { userId: u.pe1.id, type: "APPROVAL", title: { contains: u.staff.name } } }), "the project manager is asked to approve");
    rejected(await call(pm.updateTimesheet(afterSave[0].id, { hours: 7 }, u.staff)), 409, /recall the week/);
    rejected(await call(pm.deleteTimesheet(afterSave[0].id, u.staff)), 409);
    const untouched = ok(await call(pm.saveWeek({ weekStart: lastMonday, rows: [] }, u.staff)));
    assert.deepEqual([untouched.created, untouched.updated, untouched.deleted], [0, 0, 0], "locked entries are not touched by the grid");
    ok(await call(pm.recallWeek({ weekStart: lastMonday }, u.staff)));
    assert.equal(await prisma.timesheet.count({ where: { userId: u.staff.id, status: "DRAFT", date: { gte: new Date(`${lastMonday}T00:00:00Z`) } } }), 6);
    rejected(await call(pm.recallWeek({ weekStart: lastMonday }, u.staff)), 409);
    ok(await call(pm.submitWeek({ weekStart: lastMonday }, u.staff)));

    // Approval rights: the project manager (not other engineers, not the person themself).
    const ids = afterSave.map((e) => e.id);
    rejected(await call(pm.approveTimesheets({ ids }, u.pe2)), 403, /project manager of/);
    rejected(await call(pm.approveTimesheets({ ids }, u.staff)), 403);
    rejected(await call(pm.approveTimesheets({ ids: [] }, u.pe1)), 400);
    const queue = await pm.approvalQueue(u.pe1);
    assert.deepEqual(queue.map((g) => [g.userId, g.weekStart, g.hours]), [[u.staff.id, lastMonday, 38]]);
    assert.equal(queue[0].cost, 8 * 400 * 4 + 4 * 400 + 2 * 500, "the approver sees the cost of the hours");
    assert.deepEqual(await pm.approvalQueue(u.pe2), [], "other engineers see nothing to approve");
    const approved = ok(await call(pm.approveTimesheets({ ids }, u.pe1)));
    assert.deepEqual([approved.approved, approved.hours], [6, 38]);
    const approvedRow = await prisma.timesheet.findUniqueOrThrow({ where: { id: ids[0] } });
    assert.deepEqual([approvedRow.status, approvedRow.approvedById], ["APPROVED", u.pe1.id]);
    rejected(await call(pm.approveTimesheets({ ids }, u.pe1)), 409, /only submitted hours/);
    rejected(await call(pm.updateTimesheet(ids[0], { hours: 1 }, u.staff)), 409, /Approved hours are locked/);
    assert.ok(await prisma.notification.findFirst({ where: { userId: u.staff.id, title: { startsWith: "Timesheet approved" } } }));

    // The project manager can't approve their own hours; Admin / Manager can, an Admin even their own.
    ok(await call(pm.updateMember(
      (await prisma.projectMember.findFirstOrThrow({ where: { projectId: projectA, userId: u.pe1.id } })).id, { costRatePerHour: 650 }, u.mgr,
    )));
    const own = ok(await call(pm.createTimesheet({ projectId: projectA, date: twoWeeksAgo, hours: 2, notes: "Design review" }, u.pe1)));
    ok(await call(pm.submitWeek({ weekStart: twoWeeksAgo }, u.pe1)));
    rejected(await call(pm.approveTimesheets({ ids: [own.id] }, u.pe1)), 403, /your own hours/);
    assert.ok(await prisma.notification.findFirst({ where: { userId: u.mgr.id, type: "APPROVAL", title: { contains: u.pe1.name } } }), "a manager's own hours go to Admin / Manager");
    ok(await call(pm.approveTimesheets({}, u.mgr, own.id)));
    ok(await call(pm.addMember({ projectId: projectA, userId: u.admin.id, role: "Reviewer", costRatePerHour: 900 }, u.mgr)));
    const adminEntry = ok(await call(pm.createTimesheet({ projectId: projectA, date: twoWeeksAgo, hours: 1 }, u.admin)));
    ok(await call(pm.submitWeek({ weekStart: twoWeeksAgo }, u.admin)));
    ok(await call(pm.approveTimesheets({ ids: [adminEntry.id] }, u.admin)));

    // Rejection needs a reason; rejected hours are editable and go back for approval.
    ok(await call(pm.submitWeek({ weekStart: threeWeeksAgo }, u.staff)));
    const threeWeekIds = (await prisma.timesheet.findMany({ where: { userId: u.staff.id, status: "SUBMITTED" }, orderBy: { id: "asc" } })).map((e) => e.id);
    assert.equal(threeWeekIds.length, 2);
    rejected(await call(pm.rejectTimesheets({ ids: threeWeekIds, reason: "" }, u.pe1)), 422, /reason/);
    ok(await call(pm.rejectTimesheets({ ids: [threeWeekIds[1]], reason: "Book this on the fixture task" }, u.pe1)));
    const rej = await prisma.timesheet.findUniqueOrThrow({ where: { id: threeWeekIds[1] } });
    assert.deepEqual([rej.status, rej.rejectReason], ["REJECTED", "Book this on the fixture task"]);
    assert.ok(await prisma.notification.findFirst({ where: { userId: u.staff.id, title: { startsWith: "Timesheet rejected" } } }));
    ok(await call(pm.updateTimesheet(threeWeekIds[1], { taskId: t3.id }, u.staff)));
    const fixed = await prisma.timesheet.findUniqueOrThrow({ where: { id: threeWeekIds[1] } });
    assert.deepEqual([fixed.status, fixed.taskId, fixed.phaseId, fixed.rejectReason], ["DRAFT", t3.id, machining, "Book this on the fixture task"]);
    ok(await call(pm.submitWeek({ weekStart: threeWeeksAgo }, u.staff)));
    assert.equal((await prisma.timesheet.findUniqueOrThrow({ where: { id: threeWeekIds[1] } })).rejectReason, null, "resubmitting clears the reason");
    ok(await call(pm.approveTimesheets({ ids: threeWeekIds }, u.pe1)));

    // Reversing an approval is for Admin / Manager only.
    rejected(await call(pm.rejectTimesheets({ ids: [threeWeekIds[0]], reason: "Wrong project" }, u.pe1)), 403, /reverse an approval/);
    ok(await call(pm.rejectTimesheets({ ids: [threeWeekIds[0]], reason: "Wrong project" }, u.mgr)));
    assert.match((await prisma.timesheet.findUniqueOrThrow({ where: { id: threeWeekIds[0] } })).rejectReason ?? "", /^Approval reversed: Wrong project/);

    // Labour actual = approved hours × the rate booked with each entry.
    // staff: 4·8·400 + 4·400 + 2·500 (last week) + 4·400 (three weeks ago; the 20 h entry was reversed)
    // pe1: 2·650 · admin: 1·900 · op: 3 h still draft (not costed)
    const costs = await pm.projectCosts([{ id: projectA, code: codeA }]);
    const a = costs.actuals.get(projectA)!;
    const expected = 4 * 8 * 400 + 4 * 400 + 2 * 500 + 4 * 400 + 2 * 650 + 900;
    assert.equal(a.labour, expected);
    assert.equal(a.approvedHours, 38 + 4 + 2 + 1);
    assert.equal(a.draftHours, 3);
    assert.equal(a.rejectedHours, 20);
    assert.equal(a.billableHours, 0, "only the reversed 20 h entry was billable");
    assert.equal(a.total, expected);

    // Non-managers don't see individual rates.
    const staffView = await pm.getProjectDetail(projectA, u.staff);
    assert.ok(staffView);
    assert.equal(staffView.members.find((m) => m.userId === u.staff.id)?.costRatePerHour, null);
    assert.equal(staffView.timesheets[0].cost, null);
    const pmView = await pm.getProjectDetail(projectA, u.pe1);
    assert.equal(pmView?.members.find((m) => m.userId === u.staff.id)?.costRatePerHour, 500);
  });

  it("rolls material, labour and other cost up from jobcards, stock issues and expenses", async () => {
    const { prisma } = db;
    const proj = ok(await call(pm.createProject({ name: "Pump skid job", partyId: customerId, managerId: u.pe1.id, budgetMaterial: 900, budgetLabour: 0, budgetOther: 500, endDate: lib.addDaysIso(today, 30) }, u.mgr)));
    ok(await call(pm.projectAction(proj.id, "start", {}, u.pe1)));
    const other = ok(await call(pm.createProject({ name: "Other job", partyId: otherCustomerId, managerId: u.pe2.id }, u.mgr)));
    const store = await prisma.warehouse.create({ data: { code: "WH-RM", name: "Raw material store" } });
    const bay = await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Shop-floor bay" } });
    const rm1 = await prisma.item.create({ data: { code: "T-RM1", name: "SS304 bar", purchaseRate: 100 } });
    const rm2 = await prisma.item.create({ data: { code: "T-RM2", name: "EN8 plate", purchaseRate: 999 } });
    const rm3 = await prisma.item.create({ data: { code: "T-RM3", name: "Unpriced gasket" } });
    // GRN weighted average (accepted GRNs only) beats the purchase rate: (10·50 + 30·70) / 40 = 65.
    await prisma.gRN.create({ data: { number: "GRN-T-1", date: new Date(), partyId: supplierId, status: "ACCEPTED", lines: { create: [
      { itemId: rm2.id, qty: 10, qtyAccepted: 10, rate: 50 }, { itemId: rm2.id, qty: 30, qtyAccepted: 30, rate: 70 },
    ] } } });
    await prisma.gRN.create({ data: { number: "GRN-T-2", date: new Date(), partyId: supplierId, status: "PENDING", lines: { create: [{ itemId: rm2.id, qty: 100, qtyAccepted: 100, rate: 1000 }] } } });

    const jc = (number: string, data: Record<string, unknown> = {}) =>
      prisma.jobcard.create({ data: { number, date: new Date(), itemDescription: `${number} work`, qtyOrdered: 10, status: "IN_PROGRESS", ...data } });
    const j1 = await jc("JC-T-1", { projectEngineerId: u.pe1.id });
    const j2 = await jc("JC-T-2", { projectNumber: `  ${proj.code.toLowerCase()} `, status: "COMPLETED" }); // legacy free-text link
    const j3 = await jc("JC-T-3", { projectId: other.id, projectEngineerId: u.pe1.id });
    const j4 = await jc("JC-T-4", { projectEngineerId: u.pe2.id });

    // Issue slip: store → bay, consumed, 2 returned → net 8 × 100; the unpriced item counts 0 and is flagged.
    const slip = await prisma.issueSlip.create({ data: { number: "IS-T-1", date: new Date(), warehouseId: store.id, bay: "BAY-01", jobcardId: j1.id, status: "CONSUMED" } });
    const cancelled = await prisma.issueSlip.create({ data: { number: "IS-T-2", date: new Date(), warehouseId: store.id, bay: "BAY-01", jobcardId: j1.id, status: "CANCELLED" } });
    const move = (itemId: number, warehouseId: number, refType: string, refId: number, qtyIn: number, qtyOut: number) =>
      prisma.stockLedger.create({ data: { itemId, warehouseId, date: new Date(), refType, refId, qtyIn, qtyOut, balance: 0 } });
    await move(rm1.id, store.id, "ISSUE_SLIP_OUT", slip.id, 0, 10);
    await move(rm1.id, bay.id, "ISSUE_SLIP_IN", slip.id, 10, 0);
    await move(rm1.id, bay.id, "BAY_CONSUME", slip.id, 0, 8);
    await move(rm1.id, bay.id, "ISSUE_SLIP_RETURN_OUT", slip.id, 0, 2);
    await move(rm1.id, store.id, "ISSUE_SLIP_RETURN", slip.id, 2, 0);
    await move(rm3.id, store.id, "ISSUE_SLIP_OUT", slip.id, 0, 1);
    await move(rm1.id, store.id, "ISSUE_SLIP_OUT", cancelled.id, 0, 50);
    // Production batch on the legacy jobcard: consumption from the store counts, from the bay does not (already issued).
    const batch = await prisma.productionBatch.create({ data: { number: "PB-T-1", date: new Date(), jobcardId: j2.id, itemId: rm1.id, qtyPlanned: 10, status: "COMPLETED" } });
    await move(rm2.id, store.id, "PRODUCTION_CONSUME", batch.id, 0, 3);
    await move(rm1.id, bay.id, "PRODUCTION_CONSUME", batch.id, 0, 5);
    const openBatch = await prisma.productionBatch.create({ data: { number: "PB-T-2", date: new Date(), jobcardId: j2.id, itemId: rm1.id, qtyPlanned: 10, status: "IN_PROGRESS" } });
    await move(rm2.id, store.id, "PRODUCTION_CONSUME", openBatch.id, 0, 99);

    // Jobcard links: scope, conflicts, legacy matches.
    rejected(await call(pm.linkJobcards(proj.id, { jobcardIds: [j3.id] }, u.pe1)), 409, /already linked to/);
    rejected(await call(pm.linkJobcards(proj.id, { jobcardIds: [j4.id] }, u.pe1)), 404, /not assigned to you/);
    rejected(await call(pm.linkJobcards(proj.id, { jobcardIds: [j1.id] }, u.pe2)), 403);
    rejected(await call(pm.linkJobcards(proj.id, {}, u.pe1)), 422);
    const candidates = await pm.jobcardCandidates(proj.id, u.mgr);
    assert.deepEqual(candidates.filter((c) => c.legacyMatch).map((c) => c.number), ["JC-T-2"], "legacy project numbers are suggested first");
    assert.ok(!candidates.some((c) => c.number === "JC-T-3"), "jobcards of other projects are not offered");
    ok(await call(pm.linkJobcards(proj.id, { jobcardIds: [j1.id] }, u.pe1)));
    const linked = await prisma.jobcard.findUniqueOrThrow({ where: { id: j1.id } });
    assert.deepEqual([linked.projectId, linked.projectNumber], [proj.id, proj.code], "linking stamps the project number too");

    // Other: expenses booked to the project, before input GST.
    const expense = (number: string, amount: number, taxAmount: number, projectId: number | null = null) =>
      prisma.expense.create({ data: { number, date: new Date(), category: "Other", description: `${number} cost`, amount, taxAmount, projectId } });
    const e1 = await expense("EXP-T-1", 1000, 180);
    await expense("EXP-T-2", 500, 0);
    const e3 = await expense("EXP-T-3", 700, 0, other.id);
    rejected(await call(pm.linkExpenses(proj.id, { expenseIds: [e3.id] }, u.mgr)), 409, /already booked/);
    rejected(await call(pm.linkExpenses(proj.id, { expenseIds: [e1.id] }, u.pe1)), 403, /expenses/);
    ok(await call(pm.linkExpenses(proj.id, { expenseIds: [e1.id] }, u.mgr)));
    assert.ok(!(await pm.expenseCandidates(proj.id, u.mgr)).some((e) => e.id === e1.id));

    const costs = await pm.projectCosts([{ id: proj.id, code: proj.code }, { id: other.id, code: other.code }], prisma, true);
    const a = costs.actuals.get(proj.id)!;
    assert.equal(a.material, 8 * 100 + 3 * 65, "issue slip net of returns + store consumption at GRN average");
    assert.equal(a.unvaluedItems, 1);
    assert.equal(a.other, 1000, "input GST is not a project cost");
    assert.equal(a.labour, 0);
    assert.equal(a.total, 1995);
    assert.equal(costs.actuals.get(other.id)!.other, 700);
    assert.equal(costs.actuals.get(other.id)!.material, 0);
    const lines = costs.material.filter((l) => l.projectId === proj.id).map((l) => [l.docNo, l.itemCode, l.qty, l.rate, l.value]);
    assert.deepEqual(lines.sort(), [["IS-T-1", "T-RM1", 8, 100, 800], ["IS-T-1", "T-RM3", 1, 0, 0], ["PB-T-1", "T-RM2", 3, 65, 195]].sort());

    // Budget vs actual and risk: 1,995 actual against a 1,400 budget.
    const rows = await pm.listProjectRows(u.mgr, { id: proj.id });
    assert.equal(rows[0].budget.total, 1400);
    assert.equal(rows[0].usedPct, 143);
    assert.match(rows[0].risk[0], /^Over budget by/);
    assert.equal(rows[0].health, "Over budget");
    const detail = await pm.getProjectDetail(proj.id, u.mgr);
    assert.ok(detail);
    assert.deepEqual(detail.jobcards.map((j) => [j.number, j.legacy, j.material]), [["JC-T-1", false, 800], ["JC-T-2", true, 195]]);
    assert.deepEqual(detail.budgetRows.map((r) => [r.key, r.over]), [["material", true], ["labour", false], ["other", true], ["total", true]]);

    // Legacy jobcards can be adopted, and unlinking clears the stamped project number.
    ok(await call(pm.linkJobcards(proj.id, { matchLegacy: true }, u.mgr)));
    assert.equal((await prisma.jobcard.findUniqueOrThrow({ where: { id: j2.id } })).projectId, proj.id);
    ok(await call(pm.unlinkJobcards(proj.id, { jobcardIds: [j2.id] }, u.mgr)));
    const unlinked = await prisma.jobcard.findUniqueOrThrow({ where: { id: j2.id } });
    assert.deepEqual([unlinked.projectId, unlinked.projectNumber], [null, null]);
    rejected(await call(pm.unlinkJobcards(proj.id, { jobcardIds: [j3.id] }, u.mgr)), 404);
    assert.equal((await pm.projectCosts([{ id: proj.id, code: proj.code }])).actuals.get(proj.id)!.material, 800);
    ok(await call(pm.unlinkExpenses(proj.id, { expenseIds: [e1.id] }, u.mgr)));
    assert.equal((await pm.projectCosts([{ id: proj.id, code: proj.code }])).actuals.get(proj.id)!.other, 0);
  });

  it("runs the project status machine: start, hold, complete guards, frozen when closed, reopen and cancel", async () => {
    const { prisma } = db;
    const p = ok(await call(pm.createProject({ name: "Gearbox housing trial", partyId: customerId, managerId: u.pe1.id, endDate: lib.addDaysIso(today, -3), budgetLabour: 1000 }, u.mgr)));
    rejected(await call(pm.projectAction(p.id, "resume", {}, u.pe1)), 409, /can't be resumed/);
    rejected(await call(pm.projectAction(p.id, "start", {}, u.pe2)), 403);
    rejected(await call(pm.projectAction(p.id, "explode", {}, u.pe1)), 404);
    ok(await call(pm.projectAction(p.id, "start", {}, u.pe1)));
    const started = await prisma.project.findUniqueOrThrow({ where: { id: p.id } });
    assert.equal(started.status, "ACTIVE");
    assert.equal(lib.isoOf(started.startDate), today, "starting stamps the start date");

    // The end date has passed → at risk.
    const [row] = await pm.listProjectRows(u.mgr, { id: p.id });
    assert.match(row.risk.join(" "), /End date .* has passed/);
    assert.equal(row.health, "Late");

    ok(await call(pm.projectAction(p.id, "hold", { reason: "Waiting for customer drawing" }, u.pe1)));
    assert.match((await prisma.project.findUniqueOrThrow({ where: { id: p.id } })).description ?? "", /Put on hold .*Waiting for customer drawing/);
    ok(await call(pm.projectAction(p.id, "resume", {}, u.pe1)));

    // Completion guards: open tasks, open jobcards, hours waiting for approval.
    ok(await call(pm.addMember({ projectId: p.id, userId: u.staff.id, costRatePerHour: 250 }, u.pe1)));
    const phase = ok(await call(pm.createPhase({ projectId: p.id, name: "Trial" }, u.pe1)));
    const task = ok(await call(pm.createTask({ projectId: p.id, phaseId: phase.id, title: "Trial cut", assigneeId: u.staff.id, plannedHours: 3 }, u.pe1)));
    const jobcard = await prisma.jobcard.create({ data: { number: "JC-T-9", date: new Date(), itemDescription: "Trial housing", qtyOrdered: 1, status: "IN_PROGRESS", projectId: p.id } });
    rejected(await call(pm.projectAction(p.id, "complete", {}, u.pe1)), 409, /task is still open/);
    ok(await call(pm.setTaskStatus(task.id, { status: "DONE" }, u.staff)));
    rejected(await call(pm.projectAction(p.id, "complete", {}, u.pe1)), 409, /JC-T-9 is still open/);
    await prisma.jobcard.update({ where: { id: jobcard.id }, data: { status: "COMPLETED" } });
    const entryDay = lib.addDaysIso(lib.weekStartIso(today), -7);
    ok(await call(pm.createTimesheet({ projectId: p.id, taskId: task.id, date: entryDay, hours: 3 }, u.staff)));
    ok(await call(pm.submitWeek({ weekStart: entryDay }, u.staff)));
    rejected(await call(pm.projectAction(p.id, "complete", {}, u.pe1)), 409, /waiting for approval/);
    ok(await call(pm.approveTimesheets({ ids: (await prisma.timesheet.findMany({ where: { projectId: p.id } })).map((e) => e.id) }, u.pe1)));
    ok(await call(pm.projectAction(p.id, "complete", {}, u.pe1)));
    const completed = await prisma.project.findUniqueOrThrow({ where: { id: p.id }, include: { phases: true } });
    assert.equal(completed.status, "COMPLETED");
    assert.ok(completed.completedAt);
    assert.deepEqual(completed.phases.map((ph) => ph.status), ["COMPLETED"], "remaining phases close with the project");
    assert.ok(await prisma.notification.findFirst({ where: { userId: u.staff.id, title: { contains: "completed" } } }), "the team is told");
    const [closedRow] = await pm.listProjectRows(u.mgr, { id: p.id });
    assert.deepEqual([closedRow.progress, closedRow.risk, closedRow.actual.labour], [100, [], 750]);

    // Closed projects are frozen.
    rejected(await call(pm.createTask({ projectId: p.id, title: "After the fact" }, u.pe1)), 409, /reopen it/);
    rejected(await call(pm.createTimesheet({ projectId: p.id, date: entryDay, hours: 1 }, u.staff)), 409, /completed/);
    rejected(await call(pm.updateProject(p.id, { name: "Renamed" }, u.mgr)), 409);
    rejected(await call(pm.addMember({ projectId: p.id, userId: u.dh.id }, u.mgr)), 409);
    rejected(await call(pm.rejectTimesheets({ ids: (await prisma.timesheet.findMany({ where: { projectId: p.id } })).map((e) => e.id), reason: "Late change" }, u.mgr)), 409, /final/);

    // Only Admin / Manager reopen.
    rejected(await call(pm.projectAction(p.id, "reopen", {}, u.pe1)), 403, /Admin or Manager/);
    ok(await call(pm.projectAction(p.id, "reopen", {}, u.mgr)));
    const reopened = await prisma.project.findUniqueOrThrow({ where: { id: p.id } });
    assert.deepEqual([reopened.status, reopened.completedAt], ["ACTIVE", null]);

    // Cancelling needs a reason and closes the open tasks.
    const open = ok(await call(pm.createTask({ projectId: p.id, title: "Second trial" }, u.pe1)));
    rejected(await call(pm.projectAction(p.id, "cancel", { reason: "no" }, u.pe1)), 422, /reason/);
    const cancelled = ok(await call(pm.projectAction(p.id, "cancel", { reason: "Customer dropped the enquiry" }, u.pe1)));
    assert.equal(cancelled.cancelledTasks, 1);
    assert.equal((await prisma.projectTask.findUniqueOrThrow({ where: { id: open.id } })).status, "CANCELLED");
    assert.match((await prisma.project.findUniqueOrThrow({ where: { id: p.id } })).description ?? "", /Cancelled on .* by PM pe1: Customer dropped the enquiry/);
    rejected(await call(pm.projectAction(p.id, "reopen", {}, u.admin)), 409, /can't be reopened/);
    rejected(await call(pm.createTimesheet({ projectId: p.id, date: entryDay, hours: 1 }, u.staff)), 409, /cancelled/);
    assert.ok(await prisma.auditLog.findFirst({ where: { entity: "Project", entityId: p.id, action: "CANCEL" } }));
  });

  it("summarises the dashboard and timesheet pickers", async () => {
    const pump = await db.prisma.project.findFirstOrThrow({ where: { name: "Pump skid job" } });
    const e1 = await db.prisma.expense.findUniqueOrThrow({ where: { number: "EXP-T-1" } });
    ok(await call(pm.linkExpenses(pump.id, { expenseIds: [e1.id] }, u.mgr))); // 800 material + 1,000 other > 1,400 budget
    const dash = await pm.pmDashboard(u.mgr);
    assert.ok(dash.counts.active >= 2, "active projects are counted");
    assert.ok(dash.counts.atRisk >= 1, "the over-budget project is at risk");
    assert.ok(dash.atRisk.some((r) => r.reasons.some((x) => x.startsWith("Over budget"))));
    assert.ok(dash.counts.overdueTasks >= 1, "the overdue fixture task is counted");
    assert.ok(dash.overdue.some((t) => t.title === "Machine fixture plates"));
    assert.ok(dash.budgetBars.length >= 1);
    const staffDash = await pm.pmDashboard(u.staff);
    assert.ok(staffDash.mine.some((t) => t.title === "Machine fixture plates"), "my open tasks");
    assert.equal(staffDash.counts.pendingApprovals, 0, "staff approve nothing");

    const options = await pm.timesheetOptions(u.op);
    assert.deepEqual(options.map((o) => o.code), [codeA], "operators book on the open projects they're on");
    assert.ok(options[0].tasks.some((t) => t.title === "Machine fixture plates"));
    const taskOptions = await pm.taskFormOptions(u.pe2);
    assert.ok(!taskOptions.some((o) => o.id === projectA), "only projects the caller can edit tasks on");
    const pe1Options = await pm.taskFormOptions(u.pe1, [projectA]);
    assert.deepEqual(pe1Options[0].assignees.map((a) => a.id).sort(), [u.admin.id, u.pe1.id, u.staff.id].sort(), "operators are not task assignees");
  });
});
