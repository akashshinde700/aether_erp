import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import {
  buildOeeReport, clipToWindows, downtimeMinutesByScope, expectedShiftSlots, insideWindows, shiftWindow, shiftWindowsForDays, slotExpected,
  unionMinutes, type OeeLogRow, type OeeStopRow,
} from "../src/lib/oee";
import { setupPrismaTestDb } from "./helpers/prismaTestDb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const ist = (s: string) => Date.parse(`${s}:00+05:30`);

describe("downtime minutes per machine", () => {
  it("counts overlaps on one machine once but two machines down together twice", () => {
    const window = { start: ist("2026-12-21T00:00"), end: ist("2026-12-22T00:00") };
    const stops = [
      { machineId: 1, workCenterId: 7, start: ist("2026-12-21T09:00"), end: ist("2026-12-21T10:00") },
      { machineId: 1, workCenterId: 7, start: ist("2026-12-21T09:30"), end: ist("2026-12-21T10:30") },
      { machineId: 2, workCenterId: 7, start: ist("2026-12-21T09:00"), end: ist("2026-12-21T10:00") },
      { machineId: null, workCenterId: 7, start: ist("2026-12-21T09:00"), end: ist("2026-12-21T09:30") },
      { machineId: 3, workCenterId: null, start: ist("2026-12-21T11:00"), end: null },
    ];
    const now = ist("2026-12-21T11:45");
    assert.equal(downtimeMinutesByScope(stops, window, now), 90 + 60 + 30 + 45);
    // The old KPI unioned every machine together and lost the second machine's hour.
    assert.equal(unionMinutes(stops.map((s) => ({ start: s.start, end: s.end ?? now })), window), 135);
    // Clipped to the window.
    assert.equal(downtimeMinutesByScope([{ machineId: 1, workCenterId: null, start: ist("2026-12-20T23:00"), end: ist("2026-12-21T01:00") }], window, now), 60);
  });

  it("clips intervals to windows and tests membership with a half-open end", () => {
    const a = { start: ist("2026-12-21T06:00"), end: ist("2026-12-21T14:00") };
    const b = { start: ist("2026-12-21T22:00"), end: ist("2026-12-22T06:00") };
    const parts = clipToWindows({ start: ist("2026-12-21T12:00"), end: ist("2026-12-22T02:00") }, [a, b]);
    assert.deepEqual(parts, [{ start: ist("2026-12-21T12:00"), end: a.end }, { start: b.start, end: ist("2026-12-22T02:00") }]);
    assert.deepEqual(clipToWindows({ start: ist("2026-12-21T15:00"), end: ist("2026-12-21T16:00") }, [a, b]), []);
    assert.equal(insideWindows(a.start, [a]), true);
    assert.equal(insideWindows(a.end, [a]), false, "the end of a shift belongs to the next one");
  });
});

describe("shift calendar since set-up", () => {
  const A = { startTime: "06:00", endTime: "14:00", daysMask: "1111110", isActive: true, workCenterId: null };
  it("does not expect logs for shifts that started before the shift was set up", () => {
    const activeFrom = ist("2026-12-10T10:00"); // Thursday, after that day's 06:00 start
    assert.equal(slotExpected({ ...A, activeFrom }, "2026-12-10", new Set()), false);
    assert.equal(slotExpected({ ...A, activeFrom }, "2026-12-11", new Set()), true);
    assert.equal(slotExpected({ ...A, activeFrom: null }, "2026-12-10", new Set()), true, "no set-up time: every working day");
    assert.equal(slotExpected({ ...A, activeFrom }, "2026-12-11", new Set(["2026-12-11"])), false, "holiday");
    assert.equal(slotExpected({ ...A, activeFrom }, "2026-12-13", new Set()), false, "Sunday is off");
    assert.equal(slotExpected({ ...A, isActive: false }, "2026-12-11", new Set()), false);
  });

  it("counts expected machine-shifts from each shift's set-up time", () => {
    const n = expectedShiftSlots({
      days: ["2026-12-10", "2026-12-11", "2026-12-12"], // Thu, Fri, Sat
      holidays: new Set(),
      machines: [{ id: 1, workCenterId: 7 }, { id: 2, workCenterId: null }],
      shifts: [
        { ...A, activeFrom: ist("2026-12-10T10:00") }, // Fri + Sat × 2 machines
        { startTime: "22:00", endTime: "06:00", daysMask: "1111100", isActive: true, workCenterId: 7, activeFrom: ist("2026-01-01T00:00") }, // Thu + Fri × machine 1
      ],
    });
    assert.equal(n, 4 + 2);
  });

  it("expects a shift only once it has ended when given the current instant", () => {
    const C = { startTime: "22:00", endTime: "06:00", daysMask: "1111100", isActive: true, workCenterId: null, activeFrom: null };
    // Thursday's night shift runs until 06:00 on Friday.
    assert.equal(slotExpected(C, "2026-12-10", new Set(), ist("2026-12-11T02:30")), false, "still running at 02:30");
    assert.equal(slotExpected(C, "2026-12-10", new Set(), ist("2026-12-11T06:00")), true, "ended at 06:00");
    assert.equal(slotExpected(C, "2026-12-10", new Set()), true, "without an instant every working day counts, as before");
    assert.equal(slotExpected({ ...A, activeFrom: null }, "2026-12-10", new Set(), ist("2026-12-11T02:30")), true, "the day shift ended at 14:00");
    const slots = (endedBy?: number) => expectedShiftSlots({
      days: ["2026-12-10"], holidays: new Set(), machines: [{ id: 1, workCenterId: null }, { id: 2, workCenterId: null }],
      shifts: [{ ...A, activeFrom: null }, C], endedBy,
    });
    assert.equal(slots(ist("2026-12-11T02:30")), 2, "the running night shift is not expected yet");
    assert.equal(slots(ist("2026-12-11T06:00")), 4);
    assert.equal(slots(), 4);
  });

  it("lists the hours a shift ran, including overtime on a logged day off", () => {
    const C = { startTime: "22:00", endTime: "06:00", daysMask: "1111100" };
    const wins = shiftWindowsForDays(C, ["2026-12-11", "2026-12-12", "2026-12-13"], new Set(), new Set(["2026-12-13"]));
    assert.deepEqual(wins, [shiftWindow("2026-12-11", C), shiftWindow("2026-12-13", C)]);
    assert.equal(wins[0].end, ist("2026-12-12T06:00"), "the night shift runs into the next morning");
  });
});

describe("OEE report for one shift", () => {
  const A = { startTime: "06:00", endTime: "14:00" };
  const B = { startTime: "14:00", endTime: "22:00" };
  const C = { startTime: "22:00", endTime: "06:00" };
  const day = "2026-12-21";
  const log = (over: Partial<OeeLogRow>): OeeLogRow => ({
    id: 1, day, shiftId: 1, shiftLabel: "A · General", machineId: 1, machineLabel: "MC-01 · VMC", workCenterId: 7, workCenterLabel: "WC-VMC · VMC cell",
    plannedMinutes: 450, runMinutes: 400, idealCycleSeconds: 60, totalQty: 380, goodQty: 370, ...over,
  });
  const stop = (over: Partial<OeeStopRow>): OeeStopRow => ({
    id: 1, start: ist(`${day}T12:00`), end: ist(`${day}T15:00`), category: "BREAKDOWN", isPlanned: false, reason: "Spindle overheating",
    machineId: 1, machineLabel: "MC-01 · VMC", workCenterId: 7, workCenterLabel: "WC-VMC · VMC cell", ...over,
  });
  const logs = [log({ id: 1 }), log({ id: 2, shiftId: 2, shiftLabel: "B · Second", runMinutes: 420 })];
  const stops = [
    stop({ id: 1 }), // 12:00–15:00: 120 min in A, 60 min in B
    stop({ id: 2, start: ist(`${day}T18:00`), end: ist(`${day}T18:30`) }), // B
    stop({ id: 3, start: ist(`${day}T23:00`), end: ist(`${day}T23:30`) }), // no day shift
  ];
  const shiftWindows = { s1: [shiftWindow(day, A)], s2: [shiftWindow(day, B)] };
  const now = ist("2026-12-24T12:00");

  it("splits stop time between the shifts whose hours it falls in", () => {
    const r = buildOeeReport({ from: day, to: day, now, logs, stops, shiftWindows });
    assert.equal(r.summary.downtimeMinutes, 240);
    assert.equal(r.reliability.failures, 3);
    const a = r.byShift.find((x) => x.key === "s1")!;
    const b = r.byShift.find((x) => x.key === "s2")!;
    assert.equal(a.downtimeMinutes, 120);
    assert.equal(a.breakdowns, 1);
    assert.equal(a.mtbfMinutes, 400);
    assert.equal(b.downtimeMinutes, 90);
    assert.equal(b.breakdowns, 1, "the 12:00 breakdown started in shift A");
    assert.equal(b.mtbfMinutes, 420);
  });

  it("with a shift filter, downtime, Pareto and MTBF match that shift's logs", () => {
    const r = buildOeeReport({ from: day, to: day, now, logs: [logs[0]], stops, shiftWindows, shiftFilterKey: "s1" });
    assert.equal(r.summary.runMinutes, 400);
    assert.equal(r.summary.downtimeMinutes, 120, "only stop time inside 06:00–14:00");
    assert.equal(r.reliability.failures, 1);
    assert.equal(r.reliability.mtbfMinutes, 400);
    assert.equal(r.pareto[0].minutes, 120);
    assert.equal(r.byDay[0].downtimeMinutes, 120);
    assert.ok(r.notes.some((n) => n.includes("inside the hours of A · General")));
    // Before: the whole day's 240 minutes and 3 breakdowns against one shift's 400 run minutes.
    const old = buildOeeReport({ from: day, to: day, now, logs: [logs[0]], stops, shiftFiltered: true });
    assert.equal(old.summary.downtimeMinutes, 240);
  });

  it("a night shift keeps its morning, on the day it started", () => {
    const nightStops = [
      stop({ id: 4, start: ist(`${day}T23:00`), end: ist(`${day}T23:30`) }),
      stop({ id: 5, start: ist("2026-12-22T02:00"), end: ist("2026-12-22T03:00") }),
      stop({ id: 6, start: ist("2026-12-22T07:00"), end: ist("2026-12-22T08:00") }), // day shift of the next day
    ];
    const r = buildOeeReport({
      from: day, to: day, now, logs: [log({ id: 9, shiftId: 3, shiftLabel: "C · Night", runMinutes: 390 })], stops: nightStops,
      shiftWindows: { s3: [shiftWindow(day, C)] }, shiftFilterKey: "s3",
    });
    assert.equal(r.summary.downtimeMinutes, 90);
    assert.equal(r.reliability.failures, 2);
    assert.equal(r.byDay.length, 1);
    assert.equal(r.byDay[0].downtimeMinutes, 90, "the 02:00 breakdown counts on the shift's day");
  });

  it("a centre-specific shift only takes stops of its own work centre", () => {
    const other = stop({ id: 7, machineId: 2, machineLabel: "FB-01 · Welder", workCenterId: 8, workCenterLabel: "WC-WELD", start: ist(`${day}T09:00`), end: ist(`${day}T09:40`) });
    const r = buildOeeReport({
      from: day, to: day, now, logs: [logs[0]], stops: [stops[0], other], shiftWindows, shiftWorkCenters: { s1: 7, s2: null }, shiftFilterKey: "s1",
    });
    assert.equal(r.summary.downtimeMinutes, 120, "the welder's stop is not in a shift that only runs the VMC cell");
    const all = buildOeeReport({ from: day, to: day, now, logs, stops: [stops[0], other], shiftWindows, shiftWorkCenters: { s1: 7, s2: null } });
    assert.equal(all.byShift.find((x) => x.key === "s1")!.downtimeMinutes, 120);
    assert.equal(all.summary.downtimeMinutes, 180 + 40, "the plant total still has every stop");
  });
});

it("OEE review fixes through the API", { timeout: 120_000 }, async () => {
  const db = await setupPrismaTestDb();
  const { prisma } = db;
  try {
    const api = await import("../src/server/api/oee");
    const { addDays } = await import("../src/lib/oee");
    const { todayISO } = await import("../src/lib/format");

    type Res = { status: number; body: Json };
    const call = async (p: Promise<Response>): Promise<Res> => {
      try {
        const r = await p;
        return { status: r.status, body: await r.json() };
      } catch (e) {
        const err = e as { status?: number; message?: string };
        return { status: err.status ?? 500, body: { error: err.message ?? String(e) } };
      }
    };
    const ok = (r: Res): Json => {
      assert.ok(r.status >= 200 && r.status < 300, `expected success, got ${r.status}: ${JSON.stringify(r.body)}`);
      return r.body;
    };
    const rejected = (r: Res, status: number, contains?: string) => {
      assert.equal(r.status, status, JSON.stringify(r.body));
      if (contains) assert.ok(String(r.body.error).includes(contains), `"${r.body.error}" should mention "${contains}"`);
    };

    const dept = await prisma.department.create({ data: { code: "MCH", name: "Machining" } });
    const old = await prisma.department.create({ data: { code: "OLD", name: "Closed bay" } });
    const mk = async (email: string, role: SessionUser["role"], isActive = true): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], role, departmentId: dept.id, passwordHash: "unused", isActive } });
      return { id: u.id, email: u.email, name: u.name, role, departmentId: dept.id };
    };
    const admin = await mk("rv-admin@test", "ADMIN");
    const manager = await mk("rv-manager@test", "MANAGER");
    const formerManager = await mk("rv-former-manager@test", "MANAGER", false);
    const head = await mk("rv-head@test", "DEPARTMENT_HEAD");
    const formerHead = await mk("rv-former-head@test", "DEPARTMENT_HEAD", false);
    await prisma.department.update({ where: { id: dept.id }, data: { headUserId: head.id } });
    await prisma.department.update({ where: { id: old.id }, data: { headUserId: formerHead.id } });

    const wcCell = await prisma.workCenter.create({ data: { code: "WC-CELL", name: "VMC cell", departmentId: dept.id, parallelStations: 1 } });
    const wcBench = await prisma.workCenter.create({ data: { code: "WC-BENCH", name: "Fitting bench", departmentId: dept.id, parallelStations: 2 } });
    const wcB = await prisma.workCenter.create({ data: { code: "WC-B", name: "Lathe bay", departmentId: dept.id } });
    const mA = await prisma.machine.create({ data: { code: "RV-A", name: "VMC", departmentId: dept.id, workCenterId: wcCell.id } });
    const mB = await prisma.machine.create({ data: { code: "RV-B", name: "Lathe", departmentId: dept.id, workCenterId: wcB.id } });
    const mOld = await prisma.machine.create({ data: { code: "RV-OLD", name: "Drill", departmentId: old.id } });

    const A = ok(await call(api.createShift({ code: "A", name: "General", startTime: "06:00", endTime: "14:00", breakMinutes: 30, daysMask: "1111111" }, manager)));
    const W = ok(await call(api.createShift({ code: "W", name: "Lathe bay second", startTime: "14:00", endTime: "22:00", breakMinutes: 30, daysMask: "1111111", workCenterId: wcB.id }, manager)));
    const today = todayISO();
    const day = addDays(today, -3);
    const day2 = addDays(today, -4);

    /* ── whole-work-centre logs count every parallel station ── */
    const defs = ok(await call(api.machineLogDefaults(new URLSearchParams(`date=${day}&shiftId=${A.id}&workCenterId=${wcBench.id}`))));
    assert.equal(defs.plannedMinutes, 900, "(480 − 30) × 2 stations");
    assert.equal(defs.runMinutes, 900);
    assert.equal(defs.calc.stations, 2);
    assert.ok(defs.warnings.some((w: string) => w.includes("2 stations")));
    const bench = ok(await call(api.createMachineLog({ date: day, shiftId: A.id, workCenterId: wcBench.id, idealCycleSeconds: 60, totalQty: 800 }, head)));
    assert.equal(bench.plannedMinutes, 900);
    assert.ok(Math.abs(bench.performance - 800 / 900) < 1e-9, "two stations' output is not read as 178 % speed (capped to 100 %)");
    rejected(await call(api.createMachineLog({ date: day, shiftId: A.id, workCenterId: wcBench.id, plannedMinutes: 100, runMinutes: 50 }, head)), 409, "already has 900");
    const machineDefs = ok(await call(api.machineLogDefaults(new URLSearchParams(`date=${day}&shiftId=${A.id}&machineId=${mA.id}`))));
    assert.equal(machineDefs.plannedMinutes, 450, "one machine is one station");

    /* ── one shift is logged per machine or for the whole centre, never both ── */
    // The manager logs logA and logW against a jobcard with an operation in the head's department: the
    // head's corrections below rely on that department reach (the production-log row scope), not on owning them.
    const jcDept = await prisma.jobcard.create({ data: { number: "JC-RV-1", date: new Date(), itemDescription: "Pump housing", qtyOrdered: 10, status: "IN_PROGRESS" } });
    await prisma.jobcardOperation.create({ data: { jobcardId: jcDept.id, sequence: 10, processName: "VMC milling", departmentId: dept.id } });
    const logA = ok(await call(api.createMachineLog({ date: day, shiftId: A.id, machineId: mA.id, jobcardId: jcDept.id, idealCycleSeconds: 60, totalQty: 300 }, manager)));
    rejected(await call(api.createMachineLog({ date: day, shiftId: A.id, workCenterId: wcCell.id, plannedMinutes: 60, runMinutes: 60 }, head)), 409, "already logged");
    ok(await call(api.createMachineLog({ date: day2, shiftId: A.id, workCenterId: wcCell.id, idealCycleSeconds: 60, totalQty: 300 }, head)));
    rejected(await call(api.createMachineLog({ date: day2, shiftId: A.id, machineId: mA.id, plannedMinutes: 60, runMinutes: 60 }, head)), 409, "as a whole");
    // Editing the existing log of the same slot is still fine.
    ok(await call(api.updateMachineLog(logA.id, { remarks: "checked" }, head)));

    /* ── moving a log keeps its shift only where that shift applies ── */
    const logW = ok(await call(api.createMachineLog({ date: day, shiftId: W.id, machineId: mB.id, jobcardId: jcDept.id, plannedMinutes: 400, runMinutes: 380 }, manager)));
    rejected(await call(api.updateMachineLog(logW.id, { machineId: mA.id }, head)), 422, "another work centre");
    ok(await call(api.updateMachineLog(logW.id, { machineId: mB.id, remarks: "same machine" }, head)));
    // A shift shortened later does not block correcting an old log's counts, only adding time to it.
    ok(await call(api.updateShift(W.id, { endTime: "18:00" }, manager)));
    ok(await call(api.updateMachineLog(logW.id, { totalQty: 50, idealCycleSeconds: 60 }, head)));
    rejected(await call(api.updateMachineLog(logW.id, { plannedMinutes: 401 }, head)), 422, "more than shift W lasts");

    /* ── downtime list: stops that overlap the period, not only those that start in it ── */
    const overnight = ok(await call(api.createDowntime({
      machineId: mA.id, category: "BREAKDOWN", startAt: `${addDays(day, -1)}T22:00`, endAt: `${day}T02:00`, reason: "Hydraulic oil leak", actionTaken: "Replaced the hose",
    }, head)));
    const listed = ok(await call(api.listDowntime(new URLSearchParams(`from=${day}&to=${day}`))));
    assert.ok(listed.rows.some((r: Json) => r.id === overnight.id), "a breakdown from the night before, fixed inside the period");

    /* ── national holidays: the body is validated ── */
    rejected(await call(api.addNationalHolidays({ year: { year: 2030 } }, manager)), 400);
    assert.deepEqual(ok(await call(api.addNationalHolidays({ year: "2031" }, manager))), { created: 3, skipped: 0 });

    /* ── alerts go to active people only ── */
    const stopOld = ok(await call(api.createDowntime({ machineId: mOld.id, category: "BREAKDOWN", reason: "Motor tripped" }, admin)));
    const alerted = (await prisma.notification.findMany({ where: { link: `/downtime/${stopOld.id}` } })).map((n: { userId: number }) => n.userId);
    assert.deepEqual(alerted, [manager.id], "not the head who left, nor the deactivated manager");
    void formerManager;

    /* ── the OEE report: coverage since set-up and one-shift reliability ── */
    await prisma.machineDowntime.deleteMany({});
    ok(await call(api.createDowntime({ machineId: mA.id, category: "BREAKDOWN", startAt: `${day}T09:00`, endAt: `${day}T09:30`, reason: "Tool breakage", actionTaken: "New end mill" }, head)));
    ok(await call(api.createDowntime({ machineId: mA.id, category: "BREAKDOWN", startAt: `${day}T23:00`, endAt: `${day}T23:20`, reason: "Coolant pump", actionTaken: "Primed the pump" }, head)));
    const filters = { from: day, to: day, machineId: mA.id, workCenterId: null, shiftId: null };
    const fresh = await api.loadOeeReport(filters);
    assert.deepEqual(fresh.coverage, { expectedSlots: 0, loggedSlots: 0 }, "shifts set up today expect nothing from earlier days");
    await prisma.shift.updateMany({ data: { createdAt: new Date(Date.now() - 10 * 86_400_000) } });
    const all = await api.loadOeeReport(filters);
    assert.deepEqual(all.coverage, { expectedSlots: 1, loggedSlots: 1 });
    assert.equal(all.summary.downtimeMinutes, 50);
    assert.equal(all.reliability.failures, 2);
    const shiftA = await api.loadOeeReport({ ...filters, shiftId: A.id });
    assert.equal(shiftA.summary.logs, 1);
    assert.equal(shiftA.summary.downtimeMinutes, 30, "the 23:00 stop is outside shift A");
    assert.equal(shiftA.reliability.failures, 1);
    assert.equal(shiftA.reliability.mtbfMinutes, shiftA.summary.runMinutes);
    const byShift = all.byShift.find((r) => r.key === `s${A.id}`)!;
    assert.equal(byShift.downtimeMinutes, 30);
    assert.equal(byShift.breakdowns, 1);
  } finally {
    await db.cleanup();
  }
});
