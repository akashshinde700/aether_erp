import type { SessionUser } from "../../src/lib/auth";
import { todayISO } from "../../src/lib/format";
import { addDaysIso, dateOfIso, weekDaysIso, weekStartIso } from "../../src/lib/pm";
import { notifyUsers } from "../../src/lib/notify";
import {
  addMember, approveTimesheets, createPhase, createProject, createTask, linkExpenses, linkJobcards, phaseAction,
  projectAction, rejectTimesheets, saveWeek, setTaskStatus, submitWeek, updateMember,
} from "../../src/server/api/pm";
import { createExpense } from "../../src/server/api/misc";
import type { SeedCtx } from "./types";

/*
 * Project management demo data, written through the real project logic (src/server/api/pm.ts) so
 * codes, memberships, cost rates, status rules, timesheet caps and approvals are exactly what the app
 * enforces. Fictional people and parties from the core seed. Material cost comes from the core
 * seed's stock movements on the linked jobcards; the expenses are booked through createExpense
 * (balanced journals). Recent projects use dates relative to today so the current week has drafts.
 *
 *   PRJ-…-00001  Flange DN50 lot 120 (C-0001, SO-…-00001, JC-…-00001)   COMPLETED  Oct 2026, under budget
 *   PRJ-…-00002  Flange DN50 lot 80 (C-0011, SO-…-00008, JC-…-00008)    ACTIVE     hours approved / submitted / rejected / draft
 *   PRJ-…-00003  Gear blanks EN19 (C-0008, SO-…-00007, JC-…-00007)      ACTIVE     over budget and past its end date
 *   PRJ-…-00004  Pipe spools (C-0009, SO-…-00009)                        PLANNING   starts in ten days
 *   PRJ-…-00005  Shop-floor layout revamp — Bay 3 (internal)             ON_HOLD    waiting for capex approval
 */

const EMAIL = (local: string) => `${local}@shreeforge.example.com`;

async function call<T = { id: number }>(label: string, p: Promise<Response>): Promise<T> {
  const res = await p;
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(`PM seed — ${label}: ${body.error ?? res.status}`);
  return body;
}

/** Optional links into other modules' demo data (jobcards, expenses): warn and carry on if they changed. */
async function soft(label: string, run: () => Promise<Response>): Promise<{ id: number } | null> {
  try {
    return await call(label, run());
  } catch (e) {
    console.warn(e instanceof Error ? e.message : `PM seed — ${label} skipped`);
    return null;
  }
}

export async function seedPm(ctx: SeedCtx): Promise<void> {
  const { prisma, YY } = ctx;
  if ((await prisma.project.count()) > 0) return;

  const person = async (local: string): Promise<SessionUser | null> => {
    const u = await prisma.user.findUnique({ where: { email: EMAIL(local) } });
    return u ? { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: u.departmentId ?? null } : null;
  };
  const [admin, meera, sunil, rahul, suresh, prakash, ganesh, kiran, mahesh] = await Promise.all(
    ["admin", "manager", "staff", "pe.rahul", "dh.suresh", "dh.prakash", "op.ganesh", "op.kiran", "op.mahesh"].map(person),
  );
  if (!admin || !meera || !sunil || !rahul || !suresh || !prakash || !ganesh || !kiran || !mahesh) return;
  const soId = async (n: string) => (await prisma.salesOrder.findUnique({ where: { number: `SO-${YY}-${n}` }, select: { id: true } }))?.id ?? null;
  const jcId = async (n: string) => (await prisma.jobcard.findUnique({ where: { number: `JC-${YY}-${n}` }, select: { id: true } }))?.id ?? null;
  const firstNotification = (await prisma.notification.aggregate({ _max: { id: true } }))._max.id ?? 0;

  const today = todayISO();
  const rel = (n: number) => addDaysIso(today, n);
  const W0 = weekStartIso(today);
  const W1 = addDaysIso(W0, -7);
  const W2 = addDaysIso(W0, -14);
  // Capped at now: the last week's approval is stamped this Monday 10:30, which is still ahead on a Monday morning.
  const at = (iso: string, hhmm: string) => new Date(Math.min(new Date(`${iso}T${hhmm}:00+05:30`).getTime(), Date.now()));

  const member = async (projectId: number, u: SessionUser, role: string, cost: number, bill: number | null = null) => {
    const existing = await prisma.projectMember.findUnique({ where: { projectId_userId: { projectId, userId: u.id } } });
    if (existing) await call("member", updateMember(existing.id, { role, costRatePerHour: cost, billRatePerHour: bill }, admin));
    else await call("member", addMember({ projectId, userId: u.id, role, costRatePerHour: cost, billRatePerHour: bill }, admin));
  };
  const phase = async (by: SessionUser, projectId: number, name: string, startDate: string, endDate: string, description?: string) =>
    (await call("phase", createPhase({ projectId, name, startDate, endDate, description }, by))).id;
  type TaskSpec = { title: string; phaseId: number; assignee: SessionUser; hours: number; start?: string; due: string; priority?: string; dependsOnId?: number; description?: string };
  const task = async (by: SessionUser, projectId: number, t: TaskSpec) => (await call("task", createTask({
    projectId, phaseId: t.phaseId, title: t.title, assigneeId: t.assignee.id, plannedHours: t.hours, startDate: t.start ?? null,
    dueDate: t.due, priority: t.priority ?? "MEDIUM", dependsOnId: t.dependsOnId ?? null, description: t.description,
  }, by))).id;
  const move = (by: SessionUser, id: number, status: string) => call("task status", setTaskStatus(id, { status }, by));
  /** Book a person's hours for one week: rows of [projectId, taskId, billable, notes, hours Mon..Sun]. */
  const week = (u: SessionUser, weekStart: string, rows: [number, number | null, boolean, string, number[]][]) =>
    call("week", saveWeek({ weekStart, rows: rows.map(([projectId, taskId, billable, notes, hours]) => ({ projectId, taskId, billable, notes, hours })) }, u));
  const submit = (u: SessionUser, weekStart: string) => call("submit", submitWeek({ weekStart }, u));
  const entriesOf = async (projectId: number, userId: number, weekStart: string) => (await prisma.timesheet.findMany({
    where: { projectId, userId, status: "SUBMITTED", date: { gte: dateOfIso(weekStart), lte: dateOfIso(addDaysIso(weekStart, 6)) } },
    select: { id: true },
  })).map((e) => e.id);
  /** Approve a person's submitted week on a project, dated the Monday after the week. */
  const approve = async (by: SessionUser, projectId: number, u: SessionUser, weekStart: string) => {
    const ids = await entriesOf(projectId, u.id, weekStart);
    if (!ids.length) return;
    await call("approve", approveTimesheets({ ids }, by));
    const decided = addDaysIso(weekStart, 7) <= today ? addDaysIso(weekStart, 7) : today;
    await prisma.timesheet.updateMany({ where: { id: { in: ids } }, data: { submittedAt: at(addDaysIso(weekStart, 5), "18:00"), approvedAt: at(decided, "10:30") } });
  };
  /** Only the days of a week up to today (current-week drafts). */
  const upToToday = (weekStart: string, hours: number[]) => weekDaysIso(weekStart).map((d, i) => (d <= today ? hours[i] ?? 0 : 0));
  /** Book an expense through the expenses module and link it to the project (skipped if that module refuses). */
  const expense = async (projectId: number, date: string, category: string, description: string, amount: number, taxAmount: number) => {
    const e = await soft("expense", () => createExpense({ date, category, description, amount, taxAmount, partyId: null, paymentMode: "BANK", reference: "Project cost" }, admin));
    if (e) await soft("link expense", () => linkExpenses(projectId, { expenseIds: [e.id] }, admin));
  };
  const link = async (projectId: number, jobcardNo: string, by: SessionUser) => {
    const id = await jcId(jobcardNo);
    if (id) await soft(`link JC-${YY}-${jobcardNo}`, () => linkJobcards(projectId, { jobcardIds: [id] }, by));
  };

  /* ── PRJ 1 · completed in October, under budget ── */
  const p1 = await call<{ id: number; code: string }>("project 1", createProject({
    name: "Flange DN50 SS304 — lot 120", partyId: ctx.partyIds["C-0001"], salesOrderId: await soId("00001"), managerId: rahul.id,
    location: "Bay 1 — CNC cell", startDate: "2026-10-05", endDate: "2026-10-23", priority: "HIGH",
    budgetMaterial: 40000, budgetLabour: 38000, budgetOther: 5000,
    description: "120 flanges DN50 SS304 to drawing DRG-FL-450, with 20 stud-bolt kits. First-article inspection witnessed by the customer.",
  }, admin));
  await member(p1.id, rahul, "Project manager", 650, 1200);
  await member(p1.id, sunil, "Purchase coordinator", 380);
  await member(p1.id, suresh, "Production engineer", 520, 900);
  await member(p1.id, ganesh, "Machinist", 320, 600);
  const p1a = await phase(rahul, p1.id, "Drawing & material", "2026-10-05", "2026-10-07");
  const p1b = await phase(rahul, p1.id, "Machining", "2026-10-07", "2026-10-19");
  const p1c = await phase(rahul, p1.id, "Inspection & dispatch", "2026-10-19", "2026-10-23");
  const t11 = await task(rahul, p1.id, { title: "Release drawing DRG-FL-450 rev. A", phaseId: p1a, assignee: rahul, hours: 6, start: "2026-10-05", due: "2026-10-06" });
  const t12 = await task(rahul, p1.id, { title: "Issue SS304 bar and M16 hardware", phaseId: p1a, assignee: sunil, hours: 4, start: "2026-10-06", due: "2026-10-07", dependsOnId: t11 });
  const t13 = await task(rahul, p1.id, { title: "Facing & drilling — 120 nos", phaseId: p1b, assignee: suresh, hours: 40, start: "2026-10-07", due: "2026-10-13", dependsOnId: t12 });
  const t14 = await task(rahul, p1.id, { title: "Boring & grooving — 120 nos", phaseId: p1b, assignee: suresh, hours: 32, start: "2026-10-14", due: "2026-10-19", dependsOnId: t13 });
  const t15 = await task(rahul, p1.id, { title: "Final inspection, FAI and packing", phaseId: p1c, assignee: suresh, hours: 10, start: "2026-10-19", due: "2026-10-22", dependsOnId: t14 });
  await call("start 1", projectAction(p1.id, "start", {}, rahul));
  await link(p1.id, "00001", rahul);
  for (const t of [t11, t12, t13, t14, t15]) await move(rahul, t, "DONE");
  // Hours, three weeks of October (Mon 5 Oct, 12 Oct, 19 Oct).
  const oct = ["2026-10-05", "2026-10-12", "2026-10-19"];
  await week(rahul, oct[0], [[p1.id, t11, true, "Drawing release and customer clarifications", [3, 3, 0, 0, 0, 0, 0]]]);
  await week(rahul, oct[2], [[p1.id, t15, true, "FAI with the customer's quality engineer", [0, 0, 2, 0, 0, 0, 0]]]);
  await week(sunil, oct[0], [[p1.id, t12, false, "Bar cutting list, hardware kitting", [0, 2, 2, 0, 0, 0, 0]]]);
  await week(ganesh, oct[0], [[p1.id, t13, true, "Facing & drilling on CNC-VMC-02", [0, 0, 8, 8, 8, 0, 0]]]);
  await week(ganesh, oct[1], [[p1.id, t13, true, "Facing & drilling", [8, 8, 0, 0, 0, 0, 0]], [p1.id, t14, true, "Boring & grooving on LATHE-04/05", [0, 0, 8, 8, 8, 0, 0]]]);
  await week(ganesh, oct[2], [[p1.id, t14, true, "Boring — last 12 nos", [4, 0, 0, 0, 0, 0, 0]]]);
  await week(suresh, oct[1], [[p1.id, t13, false, "Setting and first-off approval", [2, 0, 2, 0, 2, 0, 0]]]);
  await week(suresh, oct[2], [[p1.id, t15, true, "Final inspection and packing", [4, 4, 0, 0, 0, 0, 0]]]);
  for (const ws of oct) for (const u of [rahul, sunil, ganesh, suresh]) if ((await prisma.timesheet.count({ where: { userId: u.id, status: "DRAFT", date: { gte: dateOfIso(ws), lte: dateOfIso(addDaysIso(ws, 6)) } } })) > 0) await submit(u, ws);
  for (const ws of oct) {
    for (const u of [sunil, ganesh, suresh]) await approve(rahul, p1.id, u, ws);
    await approve(meera, p1.id, rahul, ws);
  }
  await expense(p1.id, "2026-10-21", "Travel", "Customer FAI visit — travel and stay (flange lot 120)", 2400, 0);
  await call("complete 1", projectAction(p1.id, "complete", {}, rahul));
  await prisma.project.update({ where: { id: p1.id }, data: { completedAt: at("2026-10-23", "17:30"), createdAt: at("2026-10-03", "11:00") } });
  await prisma.projectPhase.updateMany({ where: { projectId: p1.id }, data: { completedAt: at("2026-10-23", "17:30") } });
  for (const [id, due] of [[t11, "2026-10-06"], [t12, "2026-10-07"], [t13, "2026-10-13"], [t14, "2026-10-19"], [t15, "2026-10-22"]] as const) {
    await prisma.projectTask.update({ where: { id }, data: { completedAt: at(due, "17:00") } });
  }

  /* ── PRJ 2 · active, hours in every state ── */
  const p2 = await call<{ id: number; code: string }>("project 2", createProject({
    name: "Flange DN50 — lot 80 (Deccan Thermal)", partyId: ctx.partyIds["C-0011"], salesOrderId: await soId("00008"), managerId: rahul.id,
    location: "Bay 2 — CNC cell", startDate: addDaysIso(W2, 2), endDate: rel(14), priority: "HIGH",
    budgetMaterial: 32000, budgetLabour: 18000, budgetOther: 6000,
    description: "80 flanges DN50 SS304 to DRG-FL-450 rev. B; PMI report and hydro test certificate with the dispatch.",
  }, admin));
  await member(p2.id, rahul, "Project manager", 650, 1200);
  await member(p2.id, suresh, "Production engineer", 520, 900);
  await member(p2.id, prakash, "Fixtures & hydro test", 550);
  await member(p2.id, sunil, "Purchase coordinator", 380);
  await member(p2.id, ganesh, "Machinist", 320, 600);
  await member(p2.id, mahesh, "Machinist", 300, 600);
  const p2a = await phase(rahul, p2.id, "Planning & material", addDaysIso(W2, 2), addDaysIso(W2, 4));
  const p2b = await phase(rahul, p2.id, "Machining", W1, rel(6));
  const p2c = await phase(rahul, p2.id, "Inspection & dispatch", rel(7), rel(14));
  const t21 = await task(rahul, p2.id, { title: "Confirm drawing DRG-FL-450 rev. B with the customer", phaseId: p2a, assignee: rahul, hours: 4, start: addDaysIso(W2, 2), due: addDaysIso(W2, 3) });
  const t22 = await task(rahul, p2.id, { title: "Issue SS304 bar and M16 hardware to BAY-02", phaseId: p2a, assignee: sunil, hours: 3, start: addDaysIso(W2, 3), due: addDaysIso(W2, 4), dependsOnId: t21 });
  const t23 = await task(rahul, p2.id, { title: "Facing & drilling — 80 nos", phaseId: p2b, assignee: suresh, hours: 48, start: W1, due: rel(3), priority: "HIGH", dependsOnId: t22 });
  const t24 = await task(rahul, p2.id, { title: "Boring & grooving — 80 nos", phaseId: p2b, assignee: suresh, hours: 32, start: rel(2), due: rel(6), dependsOnId: t23 });
  const t25 = await task(rahul, p2.id, { title: "Hydro-test fixture readiness", phaseId: p2b, assignee: prakash, hours: 6, start: W1, due: rel(-1), description: "Blind flanges for the test rig are still with stores." });
  const t26 = await task(rahul, p2.id, { title: "Final inspection & PMI report", phaseId: p2c, assignee: suresh, hours: 6, start: rel(7), due: rel(10), dependsOnId: t24 });
  await task(rahul, p2.id, { title: "Pack & dispatch with test certificates", phaseId: p2c, assignee: sunil, hours: 3, start: rel(12), due: rel(14), dependsOnId: t26 });
  await call("start 2", projectAction(p2.id, "start", {}, rahul));
  await link(p2.id, "00008", rahul);
  await move(rahul, t21, "DONE");
  await move(sunil, t22, "DONE");
  await call("phase 2a", phaseAction(p2a, "complete", rahul));
  await move(suresh, t23, "IN_PROGRESS");
  await move(prakash, t25, "IN_PROGRESS");
  await move(prakash, t25, "BLOCKED");
  // Two weeks ago: planning hours, approved.
  await week(rahul, W2, [[p2.id, t21, true, "Drawing review call with Deccan Thermal", [0, 0, 2, 2, 0, 0, 0]]]);
  await week(sunil, W2, [[p2.id, t22, false, `Issue slip IS-${YY}-00001 and hardware kits`, [0, 0, 0, 0, 3, 0, 0]]]);
  await submit(rahul, W2);
  await submit(sunil, W2);
  await approve(meera, p2.id, rahul, W2);
  await approve(rahul, p2.id, sunil, W2);
  // Last week: machining. Ganesh's week waits for approval, Mahesh's was sent back.
  await week(ganesh, W1, [[p2.id, t23, true, "Facing & drilling on CNC-VMC-02", [8, 8, 8, 8, 8, 0, 0]]]);
  await week(mahesh, W1, [[p2.id, t26, true, "Inspection", [0, 6, 6, 0, 0, 0, 0]]]);
  await week(suresh, W1, [[p2.id, t23, false, "Setting, first-off approval", [2, 0, 2, 0, 2, 0, 0]]]);
  await week(prakash, W1, [[p2.id, t25, false, "Hydro-test rig layout", [0, 0, 0, 3, 0, 0, 0]]]);
  for (const u of [ganesh, mahesh, suresh, prakash]) await submit(u, W1);
  await approve(rahul, p2.id, suresh, W1);
  await approve(rahul, p2.id, prakash, W1);
  const maheshIds = await entriesOf(p2.id, mahesh.id, W1);
  if (maheshIds.length) {
    await call("reject", rejectTimesheets({ ids: maheshIds, reason: "Inspection hasn't started — book these hours on Facing & drilling" }, rahul));
  }
  await prisma.timesheet.updateMany({
    where: { projectId: p2.id, status: { in: ["SUBMITTED", "REJECTED"] } },
    data: { submittedAt: at(addDaysIso(W1, 5), "18:00") },
  });
  // This week: drafts up to today.
  await week(ganesh, W0, [[p2.id, t23, true, "Facing & drilling — second half of the lot", upToToday(W0, [7.5, 7.5, 7.5, 7.5, 7.5, 0, 0])]]);
  await week(rahul, W0, [[p2.id, t23, false, "Progress review with the shop floor", upToToday(W0, [1.5, 0, 0, 0, 0, 0, 0])]]);
  await expense(p2.id, rel(-2), "Other", "Third-party PMI testing — 80 flanges", 3500, 630);
  await prisma.project.update({ where: { id: p2.id }, data: { createdAt: at(addDaysIso(W2, 1), "11:00") } });

  /* ── PRJ 3 · active, over budget and late ── */
  const p3 = await call<{ id: number; code: string }>("project 3", createProject({
    name: "Gear blanks EN19 — 15 nos (Anand Marine)", partyId: ctx.partyIds["C-0008"], salesOrderId: await soId("00007"), managerId: meera.id,
    location: "Bay 4 — gear shop", startDate: W2, endDate: rel(-2), priority: "URGENT",
    budgetMaterial: 8000, budgetLabour: 6000, budgetOther: 2000,
    description: "Hobbed gear blanks EN19 for marine gearboxes; heat treatment trial at an outside furnace because HT-FURNACE is down.",
  }, admin));
  await member(p3.id, meera, "Project manager", 700);
  await member(p3.id, rahul, "Process engineer", 650, 1200);
  await member(p3.id, kiran, "Hobbing operator", 320, 600);
  await member(p3.id, ganesh, "Blanking", 320, 600);
  const p3a = await phase(meera, p3.id, "Blanking", W2, addDaysIso(W2, 4));
  const p3b = await phase(meera, p3.id, "Hobbing & heat treatment", W1, rel(-2));
  const p3c = await phase(meera, p3.id, "Hardness check & dispatch", rel(-1), rel(4));
  const t31 = await task(meera, p3.id, { title: "Blank cutting — 15 nos", phaseId: p3a, assignee: rahul, hours: 10, start: W2, due: addDaysIso(W2, 2) });
  const t32 = await task(meera, p3.id, { title: "Hobbing — 15 nos", phaseId: p3b, assignee: rahul, hours: 12, start: W1, due: rel(-3), priority: "HIGH", dependsOnId: t31 });
  await task(meera, p3.id, { title: "Heat-treatment trial at the outside furnace", phaseId: p3b, assignee: meera, hours: 4, start: W1, due: rel(-1), priority: "URGENT" });
  await task(meera, p3.id, { title: "Hardness check & test report", phaseId: p3c, assignee: rahul, hours: 3, start: rel(-1), due: rel(3), dependsOnId: t32 });
  await call("start 3", projectAction(p3.id, "start", {}, meera));
  await link(p3.id, "00007", meera);
  await move(rahul, t31, "DONE");
  await call("phase 3a", phaseAction(p3a, "complete", meera));
  await move(rahul, t32, "IN_PROGRESS");
  await week(ganesh, W2, [[p3.id, t31, true, "Blank cutting on SAW-01", [5, 5, 0, 0, 0, 0, 0]]]);
  await week(kiran, W1, [[p3.id, t32, true, "Hobbing on HOBB-01", [6, 6, 6, 6, 0, 0, 0]]]);
  await week(rahul, W1, [[p3.id, t32, true, "Hob change-over and first-off check", [0, 0, 0, 0, 3, 0, 0]]]);
  await submit(ganesh, W2);
  await submit(kiran, W1);
  await submit(rahul, W1);
  await approve(meera, p3.id, ganesh, W2);
  await approve(meera, p3.id, kiran, W1);
  await approve(meera, p3.id, rahul, W1);
  await week(kiran, W0, [[p3.id, t32, true, "Hobbing — remaining blanks", upToToday(W0, [4, 4, 4, 4, 4, 0, 0])]]);
  await expense(p3.id, addDaysIso(W1, 3), "Other", "Heat-treatment trial at an outside furnace — 15 gear blanks", 14500, 2610);
  await prisma.project.update({ where: { id: p3.id }, data: { createdAt: at(addDaysIso(W2, -1), "16:00") } });

  /* ── PRJ 4 · planning ── */
  const p4 = await call<{ id: number; code: string }>("project 4", createProject({
    name: "Pipe spool fabrication — 3 sets (Rajkot Engineering)", partyId: ctx.partyIds["C-0009"], salesOrderId: await soId("00009"), managerId: rahul.id,
    location: "Fabrication bay", startDate: rel(10), endDate: rel(45), priority: "MEDIUM",
    budgetMaterial: 12000, budgetLabour: 6000, budgetOther: 1500,
    description: "Three SS304 pipe spool sets with flanges; hydro test at 1.5× design pressure before dispatch.",
  }, admin));
  await member(p4.id, rahul, "Project manager", 650, 1200);
  await member(p4.id, prakash, "Fabrication lead", 550, 950);
  await member(p4.id, mahesh, "Welder", 300, 600);
  const p4a = await phase(rahul, p4.id, "Design & approval", rel(10), rel(17));
  const p4b = await phase(rahul, p4.id, "Fabrication", rel(18), rel(35));
  await phase(rahul, p4.id, "Hydro test & dispatch", rel(36), rel(45));
  const t41 = await task(rahul, p4.id, { title: "Spool isometric drawings", phaseId: p4a, assignee: rahul, hours: 12, start: rel(10), due: rel(15) });
  const t42 = await task(rahul, p4.id, { title: "Weld procedure (WPS / PQR) review", phaseId: p4a, assignee: prakash, hours: 8, start: rel(14), due: rel(17), dependsOnId: t41 });
  await task(rahul, p4.id, { title: "Cut, fit-up and weld — 3 sets", phaseId: p4b, assignee: prakash, hours: 24, start: rel(18), due: rel(30), dependsOnId: t42 });
  await prisma.project.update({ where: { id: p4.id }, data: { createdAt: at(rel(-1), "15:00") } });

  /* ── PRJ 5 · internal, on hold ── */
  const p5 = await call<{ id: number; code: string }>("project 5", createProject({
    name: "Shop-floor layout revamp — Bay 3", managerId: meera.id, location: "Bay 3", startDate: W2, endDate: rel(40), priority: "LOW",
    budgetMaterial: 0, budgetLabour: 15000, budgetOther: 75000,
    description: "Re-plan Bay 3 for the new VMC and a one-piece-flow cell: survey, layout options, civil and electrical work by contractors.",
  }, admin));
  await member(p5.id, meera, "Project manager", 700);
  await member(p5.id, prakash, "Layout lead", 550);
  await member(p5.id, suresh, "Machine shop inputs", 520);
  const p5a = await phase(meera, p5.id, "Survey & layout", W2, rel(5));
  await phase(meera, p5.id, "Civil & electrical work", rel(10), rel(35));
  const t51 = await task(meera, p5.id, { title: "Measure bay & machine footprints", phaseId: p5a, assignee: prakash, hours: 6, start: W2, due: addDaysIso(W2, 2) });
  const t52 = await task(meera, p5.id, { title: "Draft layout options A / B", phaseId: p5a, assignee: suresh, hours: 10, start: W1, due: rel(5), dependsOnId: t51 });
  const t53 = await task(meera, p5.id, { title: "Electrical load survey and contractor quote", phaseId: p5a, assignee: prakash, hours: 4, start: W1, due: rel(8), description: "On hold until the capex is approved." });
  await call("start 5", projectAction(p5.id, "start", {}, meera));
  await move(prakash, t51, "DONE");
  await move(suresh, t52, "IN_PROGRESS");
  await move(prakash, t53, "BLOCKED");
  await week(prakash, W2, [[p5.id, t51, false, "Bay survey with tape and laser", [0, 6, 0, 0, 0, 0, 0]]]);
  await week(suresh, W1, [[p5.id, t52, false, "Layout option A", [0, 0, 0, 4, 0, 0, 0]]]);
  await submit(prakash, W2);
  await submit(suresh, W1);
  await approve(meera, p5.id, prakash, W2);
  await approve(meera, p5.id, suresh, W1);
  await call("hold 5", projectAction(p5.id, "hold", { reason: "Waiting for capex approval from the board" }, meera));
  await prisma.project.update({ where: { id: p5.id }, data: { createdAt: at(addDaysIso(W2, -2), "12:00") } });

  // The flow above notified people at every step; keep only what is still actionable.
  await prisma.notification.deleteMany({ where: { id: { gt: firstNotification } } });
  await notifyUsers([rahul.id], {
    type: "APPROVAL", title: `Timesheet to approve: ${ganesh.name} · ${p2.code}`, body: "40 h for last week", link: "/pm/timesheets?tab=approvals",
  });
  await notifyUsers([mahesh.id], {
    type: "APPROVAL", title: `Timesheet rejected: 12 h · ${p2.code}`, body: `${rahul.name}: Inspection hasn't started — book these hours on Facing & drilling`, link: `/pm/timesheets?week=${W1}`,
  });
  await notifyUsers([prakash.id], {
    type: "ASSIGNMENT", title: "Project task: Hydro-test fixture readiness", body: `${p2.code} · overdue`, link: `/pm/projects/${p2.id}?tab=tasks`,
  });
  await notifyUsers([meera.id], {
    type: "INFO", title: `Project ${p3.code} is over budget`, body: "Outside heat treatment and hobbing hours exceed the budget", link: `/pm/projects/${p3.id}?tab=costs`,
  });
}
