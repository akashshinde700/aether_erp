import assert from "node:assert/strict";
import { it } from "node:test";
import { NextRequest } from "next/server";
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

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const ist = (day: string, hhmm: string) => `${day}T${hhmm}`;

it("shifts, holidays, downtime, production logs, machine state and the OEE report", { timeout: 120_000 }, async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const api = await import("../src/server/api/oee");
    const { oeeExt } = await import("../src/server/api/ext/oee");
    const { can } = await import("../src/lib/permissions");
    const { addDays, weekdayIndex } = await import("../src/lib/oee");
    const { todayISO } = await import("../src/lib/format");

    /* ── fixtures ── */
    const dept = await prisma.department.create({ data: { code: "MCH", name: "Machining" } });
    const other = await prisma.department.create({ data: { code: "FAB", name: "Fabrication" } });
    const mk = async (email: string, name: string, role: SessionUser["role"], departmentId: number | null = null): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name, role, departmentId, passwordHash: "unused" } });
      return { id: u.id, email: u.email, name: u.name, role, departmentId };
    };
    const admin = await mk("oee-admin@test", "Admin", "ADMIN");
    const manager = await mk("oee-manager@test", "Manager", "MANAGER");
    const staff = await mk("oee-staff@test", "Staff", "STAFF");
    const head = await mk("oee-head@test", "Head", "DEPARTMENT_HEAD", dept.id);
    const op1 = await mk("oee-op1@test", "Operator One", "OPERATOR", dept.id);
    const op2 = await mk("oee-op2@test", "Operator Two", "OPERATOR", dept.id);
    await prisma.department.update({ where: { id: dept.id }, data: { headUserId: head.id } });
    const m1 = await prisma.machine.create({ data: { code: "T-MC1", name: "Test VMC", departmentId: dept.id } });
    const m2 = await prisma.machine.create({ data: { code: "T-MC2", name: "Test lathe", departmentId: dept.id } });
    const m3 = await prisma.machine.create({ data: { code: "T-MC3", name: "Old drill", departmentId: other.id, status: "RETIRED" } });
    const wc1 = await prisma.workCenter.create({ data: { code: "WC-CNC", name: "CNC cell", departmentId: dept.id, parallelStations: 2 } });
    const wc2 = await prisma.workCenter.create({ data: { code: "WC-OFF", name: "Closed cell", isActive: false } });
    const item = await prisma.item.create({ data: { code: "T-ITEM", name: "Test flange", type: "FINISHED", gstRate: 18, hsnCode: "848310" } });
    const route = await prisma.routingOperation.create({ data: { itemId: item.id, sequence: 10, operationName: "CNC milling", workCenterId: wc1.id, runMinutesPerUnit: 1.5 } });
    const today = todayISO();
    const jc1 = await prisma.jobcard.create({ data: { number: "JC-T-1", date: new Date(), itemId: item.id, itemDescription: "Flange", qtyOrdered: 100, status: "IN_PROGRESS", assignedOperatorId: op1.id } });
    const op = await prisma.jobcardOperation.create({ data: { jobcardId: jc1.id, sequence: 10, processName: "CNC milling", departmentId: dept.id, workCenterId: wc1.id, routingOperationId: route.id } });
    const jcCancelled = await prisma.jobcard.create({ data: { number: "JC-T-2", date: new Date(), itemDescription: "Cancelled", qtyOrdered: 1, status: "CANCELLED", assignedOperatorId: op1.id } });
    const jcOther = await prisma.jobcard.create({ data: { number: "JC-T-3", date: new Date(), itemDescription: "Someone else's", qtyOrdered: 1, status: "IN_PROGRESS", assignedOperatorId: op2.id } });
    const otherOp = await prisma.jobcardOperation.create({ data: { jobcardId: jcOther.id, sequence: 10, processName: "Turning" } });

    /* ── permissions (lib/permissions) and route table ── */
    assert.equal(can("OPERATOR", "downtime", "write"), true, "operators log stoppages and production");
    assert.equal(can("OPERATOR", "oee", "read"), false);
    assert.equal(can("STAFF", "downtime", "write"), false);
    assert.equal(can("DEPARTMENT_HEAD", "oee", "write"), false);
    assert.equal(can("MANAGER", "oee", "write"), true);
    assert.deepEqual(oeeExt.permission?.("GET", ["oee"]), { kind: "module", module: "oee", action: "read" });
    assert.deepEqual(oeeExt.permission?.("POST", ["shifts"]), { kind: "module", module: "oee", action: "write" });
    assert.deepEqual(oeeExt.permission?.("POST", ["downtime", "5", "close"]), { kind: "module", module: "downtime", action: "write" });
    assert.deepEqual(oeeExt.permission?.("GET", ["machine-logs", "defaults"]), { kind: "module", module: "downtime", action: "read" });
    assert.deepEqual(oeeExt.permission?.("DELETE", ["machine-logs", "9"]), { kind: "module", module: "downtime", action: "write" });
    assert.deepEqual(oeeExt.permission?.("POST", ["machines", "3", "work-center"]), { kind: "module", module: "machines", action: "write" });
    assert.equal(oeeExt.permission?.("GET", ["holidays", "3"]), undefined);
    assert.equal(oeeExt.permission?.("POST", ["oee"]), undefined);
    assert.equal(oeeExt.permission?.("PUT", ["downtime"]), undefined);
    assert.equal(oeeExt.permission?.("GET", ["machines"]), undefined, "the built-in machine routes stay with rbac.ts");

    /* ── machine → work centre ── */
    rejected(await call(api.setMachineWorkCenter(m1.id, { workCenterId: wc2.id }, admin)), 422, "inactive");
    rejected(await call(api.setMachineWorkCenter(99999, { workCenterId: wc1.id }, admin)), 404);
    ok(await call(api.setMachineWorkCenter(m1.id, { workCenterId: wc1.id }, admin)));
    assert.equal((await prisma.machine.findUniqueOrThrow({ where: { id: m1.id } })).workCenterId, wc1.id);

    /* ── shifts ── */
    const A = ok(await call(api.createShift({ code: "a", name: "General", startTime: "6:00", endTime: "14:00", breakMinutes: 30, daysMask: "1111110" }, manager)));
    const stored = await prisma.shift.findUniqueOrThrow({ where: { id: A.id } });
    assert.equal(stored.code, "A");
    assert.equal(stored.startTime, "06:00");
    ok(await call(api.createShift({ code: "B", name: "Second", startTime: "14:00", endTime: "22:00", breakMinutes: 30 }, manager)));
    const C = ok(await call(api.createShift({ code: "C", name: "Night", startTime: "22:00", endTime: "06:00", breakMinutes: 30, daysMask: "1111100" }, manager)));
    const listed = ok(await call(api.listShifts()));
    const night = listed.find((s: Json) => s.code === "C");
    assert.equal(night.spanMinutes, 480);
    assert.equal(night.netMinutes, 450);
    assert.equal(night.crossesMidnight, true);
    rejected(await call(api.createShift({ code: "X", name: "Overlap", startTime: "13:00", endTime: "15:00" }, manager)), 409, "Overlaps shift");
    rejected(await call(api.createShift({ code: "Y", name: "Cell overlap", startTime: "05:00", endTime: "07:00", workCenterId: wc1.id }, manager)), 409);
    rejected(await call(api.createShift({ code: "a", name: "Duplicate", startTime: "00:00", endTime: "01:00", daysMask: "0000001" }, manager)), 409, "already used");
    rejected(await call(api.createShift({ code: "Z", name: "Bad time", startTime: "25:00", endTime: "06:00" }, manager)), 422);
    rejected(await call(api.createShift({ code: "Z", name: "Long break", startTime: "06:00", endTime: "07:00", breakMinutes: 60, daysMask: "0000001" }, manager)), 422, "break");
    rejected(await call(api.createShift({ code: "Z", name: "No days", startTime: "06:00", endTime: "07:00", daysMask: "0000000" }, manager)), 422, "working day");
    rejected(await call(api.createShift({ code: "Z", name: "Bad break", startTime: "06:00", endTime: "07:00", breakMinutes: -5 }, manager)), 400);
    ok(await call(api.updateShift(C.id, { isActive: false }, manager)));
    const C2 = ok(await call(api.createShift({ code: "C2", name: "Night (cell)", startTime: "22:00", endTime: "06:00", workCenterId: wc1.id }, manager)));
    rejected(await call(api.updateShift(C.id, { isActive: true }, manager)), 409, "C2");
    ok(await call(api.deleteShift(C2.id, manager)));
    ok(await call(api.updateShift(C.id, { isActive: true }, manager)));
    rejected(await call(api.getShift(99999)), 404);

    /* ── holidays ── */
    const h = ok(await call(api.createHoliday({ date: "2027-01-26", name: "Republic Day" }, manager)));
    rejected(await call(api.createHoliday({ date: "2027-01-26", name: "Again" }, manager)), 409, "Republic Day");
    rejected(await call(api.createHoliday({ date: "2027-02-30", name: "Nope" }, manager)), 422);
    rejected(await call(api.createHoliday({ date: "2027-03-01" }, manager)), 422, "name");
    const national = ok(await call(api.addNationalHolidays({ year: 2027 }, manager)));
    assert.deepEqual(national, { created: 2, skipped: 1 });
    assert.deepEqual(ok(await call(api.addNationalHolidays({ year: 2027 }, manager))), { created: 0, skipped: 3 });
    rejected(await call(api.addNationalHolidays({ year: 1900 }, manager)), 422);
    const y2027 = ok(await call(api.listHolidays(new URLSearchParams("year=2027"))));
    assert.deepEqual(y2027.map((x: Json) => x.date), ["2027-01-26", "2027-08-15", "2027-10-02"]);
    ok(await call(api.updateHoliday(h.id, { name: "Republic Day (national)" }, manager)));
    const ind = y2027.find((x: Json) => x.date === "2027-08-15");
    rejected(await call(api.updateHoliday(ind.id, { date: "2027-01-26" }, manager)), 409);
    ok(await call(api.deleteHoliday(ind.id, manager)));
    rejected(await call(api.deleteHoliday(ind.id, manager)), 404);

    /* ── downtime: report, overlap, close ── */
    const bd = ok(await call(api.createDowntime({ machineId: m1.id, category: "BREAKDOWN", reason: "Spindle overheating", startAt: ago(2) }, op1)));
    assert.equal(bd.open, true);
    const bdRow = await prisma.machineDowntime.findUniqueOrThrow({ where: { id: bd.id } });
    assert.equal(bdRow.workCenterId, wc1.id, "work centre comes from the machine");
    assert.equal(bdRow.reportedById, op1.id);
    assert.equal(bdRow.isPlanned, false);
    const alerts = await prisma.notification.findMany({ where: { link: `/downtime/${bd.id}` } });
    assert.deepEqual(alerts.map((n) => n.userId).sort(), [manager.id, head.id].sort(), "department head and managers hear about it");
    let states = await api.machineStates();
    assert.equal(states[m1.id].state, "DOWN");
    assert.equal(states[m1.id].downtimeId, bd.id);
    assert.equal(states[m2.id].state, "RUNNING");
    assert.equal(states[m3.id].state, "RETIRED");

    rejected(await call(api.createDowntime({ machineId: m1.id, startAt: ago(1) }, op2)), 409, "Close that stoppage");
    rejected(await call(api.createDowntime({ machineId: m1.id, startAt: ago(3), minutes: 90, category: "SETUP_CHANGEOVER" }, head)), 409, "still open");
    ok(await call(api.createDowntime({ machineId: m1.id, startAt: ago(3), minutes: 30, category: "SETUP_CHANGEOVER", reason: "Fixture change" }, head)));
    rejected(await call(api.createDowntime({ machineId: m1.id, startAt: ago(2.9), minutes: 10, category: "SETUP_CHANGEOVER" }, head)), 409, "Correct that entry");
    rejected(await call(api.createDowntime({ machineId: m2.id, category: "BREAKDOWN", isPlanned: true }, head)), 422, "planned");
    rejected(await call(api.createDowntime({ machineId: m2.id, startAt: new Date(Date.now() + HOUR).toISOString() }, head)), 422, "future");
    rejected(await call(api.createDowntime({ machineId: m2.id, startAt: ago(2), endAt: ago(3), category: "NO_MATERIAL" }, head)), 422, "after the start");
    rejected(await call(api.createDowntime({ machineId: m2.id, startAt: ago(3), endAt: ago(2), minutes: 20, category: "NO_MATERIAL" }, head)), 422, "disagree");
    rejected(await call(api.createDowntime({ machineId: m2.id, startAt: ago(3), endAt: ago(2) }, head)), 422, "action taken");
    rejected(await call(api.createDowntime({ machineId: m3.id }, head)), 422, "retired");
    rejected(await call(api.createDowntime({ machineId: m1.id, workCenterId: wc2.id }, head)), 422, "another work centre");
    rejected(await call(api.createDowntime({}, head)), 422, "machine");
    rejected(await call(api.createDowntime({ machineId: m2.id, startAt: "not a date" }, head)), 400);
    rejected(await call(api.createDowntime({ machineId: m2.id, category: "COFFEE" }, head)), 400);
    rejected(await call(api.createDowntime({ machineId: m2.id, startAt: ago(72), category: "NO_OPERATOR" }, op1)), 403, "48 hours");
    rejected(await call(api.createDowntime({ machineId: m2.id, reportedById: op2.id, category: "NO_OPERATOR" }, op1)), 403);
    rejected(await call(api.createDowntime({ machineId: m2.id, jobcardId: jcOther.id, category: "NO_MATERIAL" }, op1)), 403, "not assigned");
    rejected(await call(api.createDowntime({ machineId: m2.id, jobcardId: jcCancelled.id, category: "NO_MATERIAL" }, head)), 422, "cancelled");

    rejected(await call(api.closeDowntime(bd.id, {}, op2)), 422, "action taken");
    rejected(await call(api.closeDowntime(bd.id, { endAt: ago(3), actionTaken: "x" }, op2)), 422);
    const closed = ok(await call(api.closeDowntime(bd.id, { actionTaken: "Cleaned the coolant filter, replaced the fan" }, op2)));
    assert.ok(Math.abs(closed.minutes - 120) <= 1, `about two hours, got ${closed.minutes}`);
    rejected(await call(api.closeDowntime(bd.id, { actionTaken: "again" }, op2)), 409, "already closed");
    const closedRow = await prisma.machineDowntime.findUniqueOrThrow({ where: { id: bd.id } });
    assert.equal(closedRow.closedById, op2.id);
    assert.ok(closedRow.endAt);
    assert.equal(await prisma.notification.count({ where: { userId: op1.id, link: `/downtime/${bd.id}` } }), 1, "the reporter hears it runs again");
    assert.equal(await prisma.auditLog.count({ where: { entity: "MachineDowntime", entityId: bd.id, action: "CLOSE" } }), 1);
    states = await api.machineStates();
    assert.equal(states[m1.id].state, "RUNNING");

    /* ── downtime: operator row rule ── */
    const own = ok(await call(api.createDowntime({ machineId: m2.id, category: "NO_MATERIAL", startAt: ago(1), reason: "Waiting for bar stock" }, op1)));
    rejected(await call(api.updateDowntime(own.id, { reason: "not mine" }, op2)), 403, "themselves");
    ok(await call(api.updateDowntime(own.id, { reason: "Raw material not issued" }, op1)));
    await prisma.machineDowntime.update({ where: { id: own.id }, data: { createdAt: new Date(Date.now() - 25 * HOUR) } });
    rejected(await call(api.updateDowntime(own.id, { reason: "too late" }, op1)), 403, "24 hours");
    rejected(await call(api.deleteDowntime(own.id, op1)), 403);
    ok(await call(api.updateDowntime(own.id, { endAt: ago(0.5) }, head)));
    assert.equal((await prisma.machineDowntime.findUniqueOrThrow({ where: { id: own.id } })).minutes, 30);
    ok(await call(api.updateDowntime(own.id, { endAt: null }, head)));
    assert.equal((await prisma.machineDowntime.findUniqueOrThrow({ where: { id: own.id } })).endAt, null, "blank end reopens");
    ok(await call(api.closeDowntime(own.id, { minutes: 20 }, head)));
    const pm = ok(await call(api.createDowntime({ machineId: m2.id, category: "PLANNED_MAINTENANCE", startAt: ago(6), minutes: 60, reason: "Lubrication" }, head)));
    assert.equal((await prisma.machineDowntime.findUniqueOrThrow({ where: { id: pm.id } })).isPlanned, true, "maintenance is planned by default");
    const mine = ok(await call(api.createDowntime({ machineId: m2.id, category: "OTHER", startAt: ago(8), minutes: 10, reason: "Oops" }, op1)));
    ok(await call(api.deleteDowntime(mine.id, op1)));

    // A stop on the whole work centre takes every machine in it down.
    const cell = ok(await call(api.createDowntime({ workCenterId: wc1.id, category: "POWER_FAILURE", reason: "Grid power cut" }, head)));
    states = await api.machineStates();
    assert.equal(states[m1.id].state, "DOWN");
    assert.equal(states[m1.id].viaWorkCenter, true);
    assert.equal(states[m2.id].state, "RUNNING", "m2 is not in the cell");
    ok(await call(api.closeDowntime(cell.id, {}, head)));
    const dl = ok(await call(api.listDowntime(new URLSearchParams(`machineId=${m2.id}`))));
    assert.ok(dl.rows.length >= 2);
    assert.ok(dl.rows.every((r: Json) => r.machineId === m2.id));

    /* ── production logs ── */
    // A recent weekday at least 3 days back, so that the stoppages logged "hours ago" above fall outside it.
    let day = addDays(today, -3);
    for (let k = 3; k <= 9; k++) {
      day = addDays(today, -k);
      if (weekdayIndex(day) <= 4) break; // Mon–Fri: shifts A, B and C all run
    }
    // Shift A on `day` for m1: 30 min planned maintenance and a 45 min breakdown.
    ok(await call(api.createDowntime({ machineId: m1.id, category: "PLANNED_MAINTENANCE", startAt: ist(day, "06:30"), endAt: ist(day, "07:00"), reason: "Preventive maintenance" }, head)));
    ok(await call(api.createDowntime({ machineId: m1.id, category: "BREAKDOWN", startAt: ist(day, "10:00"), endAt: ist(day, "10:45"), reason: "Tool breakage", actionTaken: "Replaced the end mill" }, head)));
    const defaults = ok(await call(api.machineLogDefaults(new URLSearchParams(`date=${day}&shiftId=${A.id}&machineId=${m1.id}&operationId=${op.id}`))));
    assert.equal(defaults.plannedMinutes, 420, "480 − 30 break − 30 maintenance");
    assert.equal(defaults.runMinutes, 375, "− 45 min breakdown");
    assert.equal(defaults.idealCycleSeconds, 90, "1.5 run minutes per unit on the routing");
    assert.equal(defaults.calc.stops.length, 2);

    const log1 = ok(await call(api.createMachineLog({ date: day, shiftId: A.id, machineId: m1.id, operationId: op.id, totalQty: 240, rejectQty: 4 }, head)));
    assert.equal(log1.plannedMinutes, 420);
    assert.equal(log1.runMinutes, 375);
    assert.equal(log1.idealCycleSeconds, 90);
    assert.ok(Math.abs(log1.performance - (240 * 1.5) / 375) < 1e-9);
    const row1 = await prisma.machineLog.findUniqueOrThrow({ where: { id: log1.id } });
    assert.equal(row1.jobcardId, jc1.id, "the operation implies its jobcard");
    assert.equal(row1.workCenterId, wc1.id);
    assert.equal(Number(row1.goodQty), 236);
    assert.equal(row1.createdById, head.id);

    rejected(await call(api.createMachineLog({ date: day, shiftId: A.id, machineId: m1.id, plannedMinutes: 100, runMinutes: 50, totalQty: 0 }, head)), 409, "already has 420");
    rejected(await call(api.createMachineLog({ date: day, machineId: m2.id, plannedMinutes: 300, runMinutes: 310 }, head)), 422, "more than the planned");
    rejected(await call(api.createMachineLog({ date: day, machineId: m2.id, plannedMinutes: 300, runMinutes: 200, totalQty: 10, goodQty: 8, rejectQty: 1 }, head)), 422, "equal the total");
    rejected(await call(api.createMachineLog({ date: day, machineId: m2.id, plannedMinutes: 300, runMinutes: 0, totalQty: 10 }, head)), 422, "cannot be zero");
    rejected(await call(api.createMachineLog({ date: day, machineId: m2.id, runMinutes: 10 }, head)), 422, "planned production minutes");
    rejected(await call(api.createMachineLog({ date: addDays(today, 1), machineId: m2.id, plannedMinutes: 60, runMinutes: 60 }, head)), 422, "future");
    rejected(await call(api.createMachineLog({ date: day, machineId: m2.id, plannedMinutes: 60, runMinutes: 60 }, op1)), 403, "today and yesterday");
    rejected(await call(api.createMachineLog({ date: today, machineId: m2.id, plannedMinutes: 60, runMinutes: 60, operatorId: op2.id }, op1)), 403);
    rejected(await call(api.createMachineLog({ date: day, machineId: m2.id, plannedMinutes: 60, runMinutes: 60, jobcardId: jcCancelled.id }, head)), 422, "cancelled");
    rejected(await call(api.createMachineLog({ date: today, machineId: m2.id, plannedMinutes: 60, runMinutes: 60, jobcardId: jcOther.id }, op1)), 403);
    rejected(await call(api.createMachineLog({ date: day, machineId: m2.id, plannedMinutes: 60, runMinutes: 60, jobcardId: jc1.id, operationId: otherOp.id }, head)), 422, "another jobcard");
    rejected(await call(api.createMachineLog({ date: day, machineId: m3.id, plannedMinutes: 60, runMinutes: 60 }, head)), 422, "retired");
    // One machine has 1440 minutes a day (a whole work centre has 1440 × its parallel stations).
    rejected(await call(api.createMachineLog({ date: day, machineId: m2.id, plannedMinutes: 2000, runMinutes: 60 }, head)), 422, "do not fit in one day");
    rejected(await call(api.createMachineLog({ date: day, machineId: m2.id, plannedMinutes: 200_000, runMinutes: 60 }, head)), 400);

    // Night shift C on `day` runs into the next morning; a breakdown at 02:00 belongs to it.
    ok(await call(api.createDowntime({ machineId: m2.id, category: "BREAKDOWN", startAt: ist(addDays(day, 1), "02:00"), endAt: ist(addDays(day, 1), "03:00"), reason: "Belt or bearing failure", actionTaken: "Replaced the belt" }, head)));
    const nightLog = ok(await call(api.createMachineLog({ date: day, shiftId: C.id, machineId: m2.id, idealCycleSeconds: 60, totalQty: 300, goodQty: 297 }, head)));
    assert.equal(nightLog.plannedMinutes, 450);
    assert.equal(nightLog.runMinutes, 390);

    const opLog = ok(await call(api.createMachineLog({ date: today, shiftId: A.id, machineId: m2.id, jobcardId: jc1.id, plannedMinutes: 200, runMinutes: 180, idealCycleSeconds: 30, totalQty: 300, goodQty: 290, rejectQty: 10 }, op1)));
    const opRow = await prisma.machineLog.findUniqueOrThrow({ where: { id: opLog.id } });
    assert.equal(opRow.operatorId, op1.id, "an operator logs in their own name");
    // jc1 is op1's jobcard, so op2 cannot even see this log (row scope): a 404, not the 403 of the row rule.
    rejected(await call(api.updateMachineLog(opLog.id, { remarks: "not mine" }, op2)), 404, "not found");
    const upd = ok(await call(api.updateMachineLog(opLog.id, { rejectQty: 20 }, op1)));
    assert.equal(upd.quality, 280 / 300, "good is derived from the stored total");
    ok(await call(api.updateMachineLog(opLog.id, { totalQty: 310 }, op1)));
    const afterTotal = await prisma.machineLog.findUniqueOrThrow({ where: { id: opLog.id } });
    assert.deepEqual([Number(afterTotal.totalQty), Number(afterTotal.goodQty), Number(afterTotal.rejectQty)], [310, 290, 20], "rejects kept, good derived");
    rejected(await call(api.updateMachineLog(opLog.id, { runMinutes: 500 }, op1)), 422);
    await prisma.machineLog.update({ where: { id: opLog.id }, data: { createdAt: new Date(Date.now() - 25 * HOUR) } });
    rejected(await call(api.updateMachineLog(opLog.id, { remarks: "late" }, op1)), 403, "24 hours");
    rejected(await call(api.deleteMachineLog(opLog.id, op1)), 403);
    // The head reaches jc1 through its operation in his department (jobcardReachWhere).
    ok(await call(api.updateMachineLog(opLog.id, { remarks: "Checked by the head" }, head)));

    // An existing log keeps its shift after the shift is deactivated (the head's own log, without a jobcard).
    ok(await call(api.updateShift(C.id, { isActive: false }, manager)));
    ok(await call(api.updateMachineLog(nightLog.id, { remarks: "kept" }, head)));
    rejected(await call(api.createMachineLog({ date: day, shiftId: C.id, machineId: m1.id, plannedMinutes: 60, runMinutes: 60 }, head)), 422, "inactive");
    rejected(await call(api.deleteShift(A.id, manager)), 409, "deactivate it instead");

    const m2Logs = new URLSearchParams(`from=${addDays(today, -10)}&to=${today}&machineId=${m2.id}`);
    const logs = ok(await call(api.listMachineLogs(m2Logs, admin)));
    assert.equal(logs.rows.length, 2);
    assert.ok(logs.rows.every((r: Json) => r.machineId === m2.id));
    assert.deepEqual(ok(await call(api.listMachineLogs(m2Logs, op2))).rows.map((r: Json) => r.id), [nightLog.id], "op2 sees the log without a jobcard, not op1's log on jc1");
    rejected(await call(api.getMachineLog(opLog.id, op2)), 404, "not found");
    assert.equal(ok(await call(api.getMachineLog(opLog.id, op1))).id, opLog.id);
    rejected(await call(api.getMachineLog(99999, admin)), 404);

    /* ── OEE report ── */
    const report = ok(await call(api.oeeReportResponse(new URLSearchParams(`from=${day}&to=${addDays(day, 1)}`))));
    assert.equal(report.summary.logs, 2);
    assert.equal(report.summary.plannedMinutes, 870);
    assert.equal(report.summary.runMinutes, 765);
    assert.equal(report.reliability.failures, 2);
    assert.equal(report.reliability.mttrMinutes, 52.5);
    assert.equal(report.pareto[0].key, "BREAKDOWN");
    assert.equal(report.pareto[0].minutes, 105);
    assert.equal(report.plannedStops.minutes, 30);
    const m1Row = report.byMachine.find((r: Json) => r.key === `m${m1.id}`);
    assert.ok(Math.abs(m1Row.availability - 375 / 420) < 1e-9);
    const byCentre = ok(await call(api.oeeReportResponse(new URLSearchParams(`from=${day}&to=${addDays(day, 1)}&workCenterId=${wc1.id}`))));
    assert.equal(byCentre.summary.logs, 1);
    const byMachine = ok(await call(api.oeeReportResponse(new URLSearchParams(`from=${day}&to=${addDays(day, 1)}&machineId=${m2.id}`))));
    assert.equal(byMachine.summary.logs, 1);
    assert.equal(byMachine.reliability.failures, 1);
    rejected(await call(api.oeeReportResponse(new URLSearchParams(`from=${today}&to=${addDays(today, -3)}`))), 422);
    rejected(await call(api.oeeReportResponse(new URLSearchParams("from=2026-13-01"))), 400);
    rejected(await call(api.oeeReportResponse(new URLSearchParams("from=2024-01-01&to=2026-01-01"))), 422, "366");
    const lenient = api.parseOeeFilters({ from: "junk", to: "2026-12-24" }, { today: "2026-12-24" });
    assert.deepEqual([lenient.from, lenient.to], ["2026-11-25", "2026-12-24"]);

    // Through the extension, as the router calls it.
    const viaExt = await call(oeeExt.get!(new NextRequest(`http://localhost/api/oee?from=${day}&to=${day}`), ["oee"], manager));
    assert.equal(viaExt.status, 200);
    assert.equal(viaExt.body.summary.logs, 2, "the day shift and the night shift that started that day");
    assert.equal(await oeeExt.get!(new NextRequest("http://localhost/api/items"), ["items"], manager), null);

    void staff;
  } finally {
    await db.cleanup();
  }
});
