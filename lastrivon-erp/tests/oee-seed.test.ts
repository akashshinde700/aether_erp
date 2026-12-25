import assert from "node:assert/strict";
import { it } from "node:test";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

it("OEE demo seed: consistent shifts, stoppages and production logs", { timeout: 120_000 }, async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const { seedOee } = await import("../prisma/seeds/oee");
    const { loadOeeReport, parseOeeFilters, machineStates } = await import("../src/server/api/oee");
    const { plannedProduction, shiftSpanMinutes, storedDay } = await import("../src/lib/oee");
    const { todayISO } = await import("../src/lib/format");

    const mch = await prisma.department.create({ data: { code: "MCH", name: "Machining" } });
    const fab = await prisma.department.create({ data: { code: "FAB", name: "Fabrication" } });
    const users: Record<string, number> = {};
    for (const [local, role, dept] of [
      ["admin", "ADMIN", null], ["manager", "MANAGER", null], ["dh.suresh", "DEPARTMENT_HEAD", mch.id], ["dh.prakash", "DEPARTMENT_HEAD", fab.id],
      ["op.ganesh", "OPERATOR", mch.id], ["op.kiran", "OPERATOR", mch.id], ["op.mahesh", "OPERATOR", fab.id],
    ] as const) {
      const u = await prisma.user.create({ data: { email: `${local}@shreeforge.example.com`, name: local, role, departmentId: dept, passwordHash: "unused" } });
      users[u.email] = u.id;
    }
    await prisma.department.update({ where: { id: mch.id }, data: { headUserId: users["dh.suresh@shreeforge.example.com"] } });
    await prisma.department.update({ where: { id: fab.id }, data: { headUserId: users["dh.prakash@shreeforge.example.com"] } });
    for (const [code, name, dept] of [
      ["MC-01", "VMC", mch.id], ["MC-02", "Turning centre", mch.id], ["MC-03", "Surface grinder", mch.id], ["MC-04", "Radial drill", mch.id],
      ["FB-01", "MIG welding", fab.id], ["FB-02", "Hydraulic press", fab.id],
    ] as const) await prisma.machine.create({ data: { code, name, departmentId: dept } });
    const jc = await prisma.jobcard.create({ data: { number: "JC-26-00007", date: new Date(), itemDescription: "Flange", qtyOrdered: 50, status: "IN_PROGRESS", assignedOperatorId: users["op.ganesh@shreeforge.example.com"] } });
    const jcOp = await prisma.jobcardOperation.create({ data: { jobcardId: jc.id, sequence: 10, processName: "VMC machining", departmentId: mch.id } });

    // One clock for the seed and the report, pinned to the latest 12:00 IST (today's, else yesterday's), so
    // the checks do not depend on the hour the test runs: between 00:00 and 06:00 IST yesterday's night shift
    // is still running, so the seed (finished shifts only) cannot have logged it yet.
    const IST = 330 * 60_000;
    const real = Date.now();
    const noon = Math.floor((real + IST) / 86_400_000) * 86_400_000 + 12 * 3_600_000 - IST;
    const now = noon <= real ? noon : noon - 86_400_000;
    const today = todayISO(new Date(now));
    const ctx = {
      prisma, YY: "26", D: (s: string) => new Date(s), daysAgo: (n: number) => new Date(now - n * 86_400_000),
      users, partyIds: {}, itemIds: {}, whIds: {}, deptIds: { MCH: mch.id, FAB: fab.id },
    };
    await seedOee(ctx, now);
    const counts = { shifts: await prisma.shift.count(), holidays: await prisma.holiday.count(), stops: await prisma.machineDowntime.count(), logs: await prisma.machineLog.count() };
    await seedOee(ctx, now);
    assert.equal(await prisma.machineLog.count(), counts.logs, "a second run adds nothing");
    assert.equal(counts.shifts, 4);
    assert.equal(await prisma.shift.count({ where: { isActive: true } }), 3);
    assert.equal(counts.holidays, 12);
    assert.ok(counts.stops > 50, `stoppages: ${counts.stops}`);
    assert.ok(counts.logs > 300, `logs: ${counts.logs}`);

    const machines = await prisma.machine.findMany();
    const code = new Map(machines.map((m) => [m.id, m.code]));
    const stops = await prisma.machineDowntime.findMany({ orderBy: { startAt: "asc" } });
    const open = stops.filter((s) => !s.endAt);
    assert.equal(open.length, 1);
    assert.equal(code.get(open[0].machineId!), "MC-03");
    assert.equal(open[0].category, "BREAKDOWN");
    const states = await machineStates();
    assert.equal(states[open[0].machineId!].state, "DOWN");
    assert.equal(machines.filter((m) => states[m.id].state === "RUNNING").length, 5);

    for (const s of stops) {
      if (s.endAt) {
        assert.ok(s.endAt > s.startAt);
        assert.equal(s.minutes, Math.round((s.endAt.getTime() - s.startAt.getTime()) / 60_000));
        assert.ok(s.endAt.getTime() <= now);
      }
      if (s.category === "BREAKDOWN" && s.endAt) assert.ok(s.actionTaken, `breakdown #${s.id} closed without an action`);
      assert.equal(s.isPlanned, s.category === "PLANNED_MAINTENANCE");
    }
    const byMachine = new Map<number, typeof stops>();
    for (const s of stops) byMachine.set(s.machineId!, [...(byMachine.get(s.machineId!) ?? []), s]);
    for (const [, list] of byMachine) {
      for (let i = 1; i < list.length; i++) {
        assert.ok((list[i - 1].endAt ?? new Date(8.64e15)) <= list[i].startAt, "stoppages on one machine never overlap");
      }
    }

    const shifts = new Map((await prisma.shift.findMany()).map((s) => [s.id, s]));
    const logs = await prisma.machineLog.findMany();
    const slots = new Set<string>();
    let withJob = 0;
    for (const l of logs) {
      const shift = shifts.get(l.shiftId!)!;
      const key = `${l.machineId}|${storedDay(l.date)}|${l.shiftId}`;
      assert.ok(!slots.has(key), "one log per machine per shift");
      slots.add(key);
      assert.ok(storedDay(l.date) <= today);
      assert.ok(l.runMinutes <= l.plannedMinutes && l.plannedMinutes <= shiftSpanMinutes(shift));
      assert.ok(Number(l.idealCycleSeconds) > 0);
      assert.ok(Math.abs(Number(l.goodQty) + Number(l.rejectQty) - Number(l.totalQty)) < 1e-9);
      const own = stops.filter((s) => s.machineId === l.machineId).map((s) => ({ start: s.startAt.getTime(), end: s.endAt?.getTime() ?? null, isPlanned: s.isPlanned }));
      const pp = plannedProduction(shift, storedDay(l.date), own, now);
      assert.equal(l.plannedMinutes, pp.plannedMinutes, `planned minutes follow the shift and planned stops (log #${l.id})`);
      if (!own.some((s) => s.end === null)) assert.equal(l.runMinutes, pp.runMinutes, `run minutes follow the recorded stops (log #${l.id})`);
      if (l.jobcardId) {
        withJob += 1;
        assert.equal(l.jobcardId, jc.id);
        assert.equal(l.operationId, jcOp.id);
      }
    }
    assert.ok(withJob > 0, "recent MC-01 logs are booked on the running jobcard");

    const report = await loadOeeReport(parseOeeFilters({}, { today }), prisma, now);
    assert.ok(report.summary.oee !== null && report.summary.oee > 0.5 && report.summary.oee < 0.95, `OEE ${report.summary.oee}`);
    assert.equal(report.coverage?.expectedSlots, report.coverage?.loggedSlots, "every scheduled machine-shift up to yesterday has a log");
    assert.equal(report.unexplainedLossMinutes, 0);
    assert.equal(report.pareto[0].key, "BREAKDOWN");
    assert.ok(report.reliability.mttrMinutes !== null && report.reliability.mtbfMinutes !== null);

    // At night the report does not count the night shift that is still running as missing: read it at
    // 02:30 IST after the latest night shift C ran, without that night's logs (operators write them at 06:00).
    const { addDays, dayToDate, istMidnight, isWorkingDay } = await import("../src/lib/oee");
    const shiftC = await prisma.shift.findFirstOrThrow({ where: { code: "C" } });
    const holidayDays = new Set((await prisma.holiday.findMany()).map((h) => storedDay(h.date)));
    let night = addDays(today, -1);
    while (!isWorkingDay(shiftC.daysMask, night) || holidayDays.has(night)) night = addDays(night, -1);
    const dropped = await prisma.machineLog.deleteMany({ where: { shiftId: shiftC.id, date: dayToDate(night) } });
    assert.ok(dropped.count > 0, `the seed logged night shift C of ${night} once it ended`);
    const at0230 = istMidnight(addDays(night, 1)) + 150 * 60_000;
    const atNight = await loadOeeReport(parseOeeFilters({ from: addDays(night, -6) }, { today: addDays(night, 1) }), prisma, at0230);
    assert.ok(atNight.coverage && atNight.coverage.expectedSlots > 0, "earlier shifts of that week are expected");
    assert.equal(atNight.coverage?.expectedSlots, atNight.coverage?.loggedSlots, "the night shift still running at 02:30 is not missing yet");
  } finally {
    await db.cleanup();
  }
});
