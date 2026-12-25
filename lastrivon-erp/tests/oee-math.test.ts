import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addLog, buildOeeReport, crossesMidnight, dayCount, daysMaskLabel, emptyTotals, expectedShiftSlots, fmtDuration, fmtPct,
  isIsoDay, isValidDaysMask, isWorkingDay, istClockLabel, istDay, istMidnight, logFactors, minutesByIstDay, oeeBand, oeeFactors,
  pareto, parseHHMM, parseIstDateTime, plannedProduction, reliability, shiftNetMinutes, shiftSpanMinutes, shiftWindow,
  shiftsOverlap, shiftScopesMeet, sumTotals, unionMinutes, weekStart, weekdayIndex, type OeeLogRow, type OeeStopRow,
} from "../src/lib/oee";

const MIN = 60_000;
const ist = (s: string) => Date.parse(`${s}:00+05:30`);
const close = (a: number | null, b: number, eps = 1e-9) => {
  assert.ok(a !== null, `expected ${b}, got null`);
  assert.ok(Math.abs(a - b) < eps, `expected ${b}, got ${a}`);
};

describe("business days and IST date-times", () => {
  it("validates calendar days and maps them to IST instants", () => {
    assert.equal(isIsoDay("2026-12-24"), true);
    assert.equal(isIsoDay("2026-02-30"), false);
    assert.equal(isIsoDay("24-12-2026"), false);
    assert.equal(new Date(istMidnight("2026-12-24")).toISOString(), "2026-12-23T18:30:00.000Z");
    assert.equal(istDay(Date.parse("2026-12-23T18:30:00.000Z")), "2026-12-24");
    assert.equal(istDay(Date.parse("2026-12-23T18:29:59.000Z")), "2026-12-23");
    assert.equal(dayCount("2026-12-01", "2026-12-31"), 31);
    assert.equal(dayCount("2026-12-31", "2026-12-01"), 0);
    assert.equal(weekdayIndex("2026-12-28"), 0, "28 Dec 2026 is a Monday");
    assert.equal(weekdayIndex("2026-12-27"), 6, "27 Dec 2026 is a Sunday");
    assert.equal(weekStart("2026-12-24"), "2026-12-21");
  });

  it("reads zone-less form values as IST wall-clock time and keeps explicit zones", () => {
    assert.equal(parseIstDateTime("2026-12-24T10:00")?.toISOString(), "2026-12-24T04:30:00.000Z");
    assert.equal(parseIstDateTime("2026-12-24 10:00:30")?.toISOString(), "2026-12-24T04:30:30.000Z");
    assert.equal(parseIstDateTime("2026-12-24T10:00:00.000Z")?.toISOString(), "2026-12-24T10:00:00.000Z");
    assert.equal(parseIstDateTime("2026-12-24T10:00:00+05:30")?.toISOString(), "2026-12-24T04:30:00.000Z");
    assert.equal(parseIstDateTime("2026-02-30T10:00"), null);
    assert.equal(parseIstDateTime("2026-12-24T24:00"), null);
    assert.equal(parseIstDateTime("yesterday"), null);
    assert.equal(parseIstDateTime(42), null);
    assert.equal(istClockLabel(Date.parse("2026-12-24T04:30:00.000Z")), "24 Dec, 10:00");
  });
});

describe("shift calendar", () => {
  it("measures day shifts, night shifts across midnight and 24-hour shifts", () => {
    assert.equal(parseHHMM("06:00"), 360);
    assert.equal(parseHHMM("6:05"), 365);
    assert.equal(parseHHMM("24:00"), null);
    assert.equal(parseHHMM("12:60"), null);
    assert.equal(shiftSpanMinutes({ startTime: "06:00", endTime: "14:00" }), 480);
    assert.equal(shiftSpanMinutes({ startTime: "22:00", endTime: "06:00" }), 480, "night shift wraps past midnight");
    assert.equal(shiftSpanMinutes({ startTime: "20:00", endTime: "08:30" }), 750);
    assert.equal(shiftSpanMinutes({ startTime: "07:00", endTime: "07:00" }), 1440, "equal start and end is a 24-hour shift");
    assert.equal(shiftSpanMinutes({ startTime: "7am", endTime: "15:00" }), 0, "an unreadable clock time gives no span");
    assert.equal(crossesMidnight({ startTime: "22:00", endTime: "06:00" }), true);
    assert.equal(crossesMidnight({ startTime: "06:00", endTime: "14:00" }), false);
    assert.equal(shiftNetMinutes({ startTime: "22:00", endTime: "06:00", breakMinutes: 30 }), 450);
    assert.equal(shiftNetMinutes({ startTime: "06:00", endTime: "06:30", breakMinutes: 45 }), 0, "never negative");
  });

  it("places a night shift window on the day it starts and the next morning", () => {
    const w = shiftWindow("2026-12-24", { startTime: "22:00", endTime: "06:00" });
    assert.equal(new Date(w.start).toISOString(), "2026-12-24T16:30:00.000Z");
    assert.equal(new Date(w.end).toISOString(), "2026-12-25T00:30:00.000Z");
    assert.equal((w.end - w.start) / MIN, 480);
    const parts = minutesByIstDay(w);
    assert.deepEqual(parts, [{ day: "2026-12-24", minutes: 120 }, { day: "2026-12-25", minutes: 360 }]);
  });

  it("detects overlapping shifts, the night shift and the Sunday→Monday wrap included", () => {
    const A = { startTime: "06:00", endTime: "14:00", daysMask: "1111110" };
    const B = { startTime: "14:00", endTime: "22:00", daysMask: "1111110" };
    const C = { startTime: "22:00", endTime: "06:00", daysMask: "1111100" };
    assert.equal(shiftsOverlap(A, B), false, "back-to-back shifts touch but do not overlap");
    assert.equal(shiftsOverlap(B, C), false);
    assert.equal(shiftsOverlap(A, C), false, "night shift ends exactly when the morning shift starts");
    assert.equal(shiftsOverlap({ startTime: "05:00", endTime: "13:00", daysMask: "0100000" }, C), true, "Monday night runs into Tuesday 05:00");
    assert.equal(shiftsOverlap({ startTime: "05:00", endTime: "13:00", daysMask: "1000000" }, { ...C, daysMask: "0000001" }), true, "Sunday night wraps into Monday");
    assert.equal(shiftsOverlap({ startTime: "05:00", endTime: "13:00", daysMask: "1000000" }, { ...C, daysMask: "0000010" }), false, "Saturday night ends on Sunday morning");
    assert.equal(shiftsOverlap({ ...A, daysMask: "0000001" }, A), false, "different days");
    assert.equal(shiftScopesMeet({ workCenterId: null }, { workCenterId: 4 }), true, "a plant-wide shift meets every work centre");
    assert.equal(shiftScopesMeet({ workCenterId: 3 }, { workCenterId: 4 }), false);
  });

  it("reads working-day masks", () => {
    assert.equal(isValidDaysMask("1111110"), true);
    assert.equal(isValidDaysMask("0000000"), false, "at least one working day");
    assert.equal(isValidDaysMask("111111"), false);
    assert.equal(daysMaskLabel("1111110"), "Mon–Sat");
    assert.equal(daysMaskLabel("1111111"), "Every day");
    assert.equal(daysMaskLabel("1010100"), "Mon, Wed, Fri");
    assert.equal(isWorkingDay("1111110", "2026-12-27"), false, "Sunday off");
    assert.equal(isWorkingDay("1111110", "2026-12-26"), true, "Saturday on");
  });

  it("works out planned production time from the shift, its break and recorded stops", () => {
    const shift = { startTime: "06:00", endTime: "14:00", breakMinutes: 30 };
    const day = "2026-12-24";
    // 06:30–07:30 planned maintenance; 07:00–08:00 breakdown (overlaps the maintenance by 30 min);
    // 13:30–15:00 power cut (only 30 min inside the shift); a stop on another day is ignored.
    const stops = [
      { start: ist(`${day}T06:30`), end: ist(`${day}T07:30`), isPlanned: true },
      { start: ist(`${day}T07:00`), end: ist(`${day}T08:00`), isPlanned: false },
      { start: ist(`${day}T13:30`), end: ist(`${day}T15:00`), isPlanned: false },
      { start: ist("2026-12-23T08:00"), end: ist("2026-12-23T09:00"), isPlanned: false },
    ];
    const p = plannedProduction(shift, day, stops);
    assert.equal(p.spanMinutes, 480);
    assert.equal(p.breakMinutes, 30);
    assert.equal(p.plannedDowntimeMinutes, 60);
    assert.equal(p.unplannedDowntimeMinutes, 60, "30 min of the breakdown not already planned + 30 min of the power cut");
    assert.equal(p.plannedMinutes, 390, "480 − 30 break − 60 planned maintenance");
    assert.equal(p.runMinutes, 330);

    const open = plannedProduction(shift, day, [{ start: ist(`${day}T12:00`), end: null, isPlanned: false }], ist(`${day}T13:00`));
    assert.equal(open.unplannedDowntimeMinutes, 60, "an open breakdown runs until now");
    assert.equal(open.runMinutes, 390);

    const night = plannedProduction({ startTime: "22:00", endTime: "06:00", breakMinutes: 30 }, day,
      [{ start: ist("2026-12-25T02:00"), end: ist("2026-12-25T03:00"), isPlanned: false }]);
    assert.equal(night.plannedMinutes, 450);
    assert.equal(night.runMinutes, 390, "a stop after midnight still belongs to the night shift that started the day before");

    const allDown = plannedProduction(shift, day, [{ start: ist(`${day}T05:00`), end: ist(`${day}T15:00`), isPlanned: false }]);
    assert.equal(allDown.runMinutes, 0, "never negative");
  });

  it("counts union minutes once and clips to a window", () => {
    const list = [{ start: 0, end: 30 * MIN }, { start: 20 * MIN, end: 50 * MIN }, { start: 60 * MIN, end: 70 * MIN }];
    assert.equal(unionMinutes(list), 60);
    assert.equal(unionMinutes(list, { start: 25 * MIN, end: 65 * MIN }), 30);
  });

  it("expects one log per machine per scheduled shift, skipping holidays and days off", () => {
    const days = ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27"]; // Thu (holiday Fri), Sat, Sun
    const shifts = [
      { startTime: "06:00", endTime: "14:00", daysMask: "1111110", workCenterId: null },
      { startTime: "22:00", endTime: "06:00", daysMask: "1111100", workCenterId: 7 },
      { startTime: "14:00", endTime: "22:00", daysMask: "1111111", workCenterId: null, isActive: false },
    ];
    const machines = [{ id: 1, workCenterId: 7 }, { id: 2, workCenterId: null }];
    // Thu: A×2 + C×1 = 3; Fri holiday; Sat: A×2 = 2; Sun: none.
    assert.equal(expectedShiftSlots({ days, holidays: new Set(["2026-12-25"]), machines, shifts }), 5);
  });
});

describe("OEE maths", () => {
  it("multiplies availability, performance and quality", () => {
    const f = logFactors({ plannedMinutes: 420, runMinutes: 378, idealCycleSeconds: 60, totalQty: 340, goodQty: 330 });
    close(f.availability, 378 / 420);
    close(f.performance, 340 / 378);
    close(f.quality, 330 / 340);
    close(f.oee, (378 / 420) * (340 / 378) * (330 / 340));
    close(f.oee, (60 * 330) / 60 / 420, 1e-12); // OEE = good count × ideal cycle ÷ planned time
  });

  it("zero run time: availability 0, OEE 0, performance not measurable", () => {
    const f = logFactors({ plannedMinutes: 450, runMinutes: 0, idealCycleSeconds: 90, totalQty: 0, goodQty: 0 });
    assert.equal(f.availability, 0);
    assert.equal(f.performance, null);
    assert.equal(f.quality, null);
    assert.equal(f.oee, 0, "a machine that never ran has 0 % OEE, not 'unknown'");
  });

  it("no planned time: everything unmeasured (never a division by zero)", () => {
    const f = oeeFactors(emptyTotals());
    assert.deepEqual(f, { availability: null, performance: null, quality: null, oee: null });
    const g = logFactors({ plannedMinutes: 0, runMinutes: 0, idealCycleSeconds: 30, totalQty: 0, goodQty: 0 });
    assert.equal(g.oee, null);
  });

  it("over-100 % performance is capped per log, and the log is flagged", () => {
    const t = addLog(emptyTotals(), { plannedMinutes: 400, runMinutes: 300, idealCycleSeconds: 60, totalQty: 450, goodQty: 450 });
    assert.equal(t.logsAboveIdeal, 1);
    assert.equal(t.idealMinutes, 300, "ideal minutes capped at the run time");
    const f = oeeFactors(t);
    assert.equal(f.performance, 1);
    close(f.oee, 0.75);
    // A capped log cannot lift a slow log on another machine above its real speed.
    addLog(t, { plannedMinutes: 400, runMinutes: 400, idealCycleSeconds: 60, totalQty: 200, goodQty: 200 });
    close(oeeFactors(t).performance, (300 + 200) / 700);
  });

  it("run time above planned time is capped (availability never above 100 %)", () => {
    const f = logFactors({ plannedMinutes: 400, runMinutes: 480, idealCycleSeconds: 60, totalQty: 300, goodQty: 300 });
    assert.equal(f.availability, 1);
    close(f.performance, 300 / 400);
  });

  it("parts without an ideal cycle time are left out of performance but count for quality", () => {
    const t = emptyTotals();
    addLog(t, { plannedMinutes: 480, runMinutes: 420, idealCycleSeconds: 0, totalQty: 100, goodQty: 90 });
    assert.equal(t.logsWithoutIdeal, 1);
    let f = oeeFactors(t);
    close(f.availability, 420 / 480);
    assert.equal(f.performance, null);
    close(f.quality, 0.9);
    assert.equal(f.oee, null, "OEE cannot be stated without a speed");
    addLog(t, { plannedMinutes: 480, runMinutes: 480, idealCycleSeconds: 120, totalQty: 200, goodQty: 200 });
    f = oeeFactors(t);
    close(f.performance, 400 / 480, 1e-12);
    close(f.quality, 290 / 300);
  });

  it("all rejects: quality 0 and OEE 0", () => {
    const f = logFactors({ plannedMinutes: 480, runMinutes: 400, idealCycleSeconds: 60, totalQty: 50, goodQty: 0 });
    assert.equal(f.quality, 0);
    assert.equal(f.oee, 0);
  });

  it("groups are summed before dividing, not averaged", () => {
    const short = addLog(emptyTotals(), { plannedMinutes: 60, runMinutes: 60, idealCycleSeconds: 60, totalQty: 60, goodQty: 60 });
    const long = addLog(emptyTotals(), { plannedMinutes: 480, runMinutes: 240, idealCycleSeconds: 60, totalQty: 240, goodQty: 240 });
    const f = oeeFactors(sumTotals([short, long]));
    close(f.availability, 300 / 540);
    assert.notEqual(f.availability, (1 + 0.5) / 2);
  });

  it("ignores junk numbers instead of producing NaN", () => {
    const f = logFactors({ plannedMinutes: "480", runMinutes: "abc", idealCycleSeconds: null, totalQty: "", goodQty: "x" });
    assert.equal(f.availability, 0);
    assert.equal(f.oee, 0);
  });

  it("bands and formats", () => {
    assert.equal(oeeBand(0.86).key, "WORLD_CLASS");
    assert.equal(oeeBand(0.6).key, "TYPICAL");
    assert.equal(oeeBand(0.45).key, "LOW");
    assert.equal(oeeBand(0.1).key, "VERY_LOW");
    assert.equal(oeeBand(null).key, "NONE");
    assert.equal(fmtPct(0.8523), "85.2%");
    assert.equal(fmtPct(null), "—");
    assert.equal(fmtDuration(45), "45 min");
    assert.equal(fmtDuration(125), "2 h 05 min");
    assert.equal(fmtDuration(3000), "2 d 2 h");
  });
});

describe("Pareto, MTTR and MTBF", () => {
  it("orders losses largest first with cumulative share and the vital few", () => {
    const rows = pareto([
      { key: "NO_MATERIAL", label: "No material", minutes: 60, count: 2 },
      { key: "BREAKDOWN", label: "Breakdown", minutes: 300, count: 3 },
      { key: "SETUP_CHANGEOVER", label: "Setup", minutes: 120, count: 6 },
      { key: "OTHER", label: "Other", minutes: 20, count: 1 },
      { key: "POWER_FAILURE", label: "Power", minutes: 0, count: 1 },
    ]);
    assert.deepEqual(rows.map((r) => r.key), ["BREAKDOWN", "SETUP_CHANGEOVER", "NO_MATERIAL", "OTHER"]);
    assert.deepEqual(rows.map((r) => r.pct), [60, 24, 12, 4]);
    assert.deepEqual(rows.map((r) => r.cumulativePct), [60, 84, 96, 100]);
    assert.deepEqual(rows.map((r) => r.vital), [true, true, false, false], "the row that crosses 80 % is still vital");
    assert.deepEqual(pareto([]), []);
  });

  it("MTTR uses closed breakdowns, MTBF counts open ones too", () => {
    const t0 = Date.parse("2026-12-01T00:00:00Z");
    const r = reliability([
      { start: t0, end: t0 + 30 * MIN },
      { start: t0 + 1000 * MIN, end: t0 + 1090 * MIN },
      { start: t0 + 5000 * MIN, end: null },
    ], 6000);
    assert.equal(r.failures, 3);
    assert.equal(r.closedFailures, 2);
    assert.equal(r.openFailures, 1);
    assert.equal(r.repairMinutes, 120);
    assert.equal(r.mttrMinutes, 60);
    assert.equal(r.mtbfMinutes, 2000);
  });

  it("no breakdowns, or only open ones, or no run time", () => {
    const none = reliability([], 6000);
    assert.equal(none.mttrMinutes, null);
    assert.equal(none.mtbfMinutes, null, "no failure: MTBF is not a number of minutes");
    const openOnly = reliability([{ start: 0, end: null }], 600);
    assert.equal(openOnly.mttrMinutes, null);
    assert.equal(openOnly.mtbfMinutes, 600);
    assert.equal(reliability([{ start: 0, end: 10 * MIN }], 0).mtbfMinutes, null);
  });
});

describe("OEE report", () => {
  const log = (over: Partial<OeeLogRow>): OeeLogRow => ({
    id: 1, day: "2026-12-21", shiftId: 1, shiftLabel: "A · General", machineId: 1, machineLabel: "MC-01 · VMC",
    workCenterId: null, workCenterLabel: null, plannedMinutes: 450, runMinutes: 400, idealCycleSeconds: 60, totalQty: 380, goodQty: 370,
    ...over,
  });
  const stop = (over: Partial<OeeStopRow>): OeeStopRow => ({
    id: 1, start: ist("2026-12-21T09:00"), end: ist("2026-12-21T09:50"), category: "BREAKDOWN", isPlanned: false,
    reason: "Spindle overheating", machineId: 1, machineLabel: "MC-01 · VMC", workCenterId: null, workCenterLabel: null, ...over,
  });

  it("builds groups, trends, Pareto and reliability from logs and stops", () => {
    const now = ist("2026-12-24T12:00");
    const report = buildOeeReport({
      from: "2026-12-21",
      to: "2026-12-24",
      now,
      logs: [
        log({ id: 1 }),
        log({ id: 2, day: "2026-12-22", machineId: 2, machineLabel: "MC-02 · Lathe", runMinutes: 300, totalQty: 200, goodQty: 200, idealCycleSeconds: 60 }),
        log({ id: 3, day: "2026-12-22", shiftId: 2, shiftLabel: "B · Second", runMinutes: 450, totalQty: 500, goodQty: 500 }),
      ],
      stops: [
        stop({ id: 1 }),
        stop({ id: 2, machineId: 2, machineLabel: "MC-02 · Lathe", start: ist("2026-12-22T07:00"), end: ist("2026-12-22T09:30"), category: "NO_MATERIAL", reason: "Raw material not issued" }),
        stop({ id: 3, start: ist("2026-12-20T22:00"), end: ist("2026-12-21T01:00"), reason: "Hydraulic oil leak" }),
        stop({ id: 4, start: ist("2026-12-24T11:00"), end: null, reason: "Coolant pump failure" }),
        stop({ id: 5, start: ist("2026-12-23T06:00"), end: ist("2026-12-23T08:00"), category: "PLANNED_MAINTENANCE", isPlanned: true, reason: "Preventive maintenance" }),
      ],
    });
    assert.equal(report.days, 4);
    assert.equal(report.summary.logs, 3);
    assert.equal(report.summary.plannedMinutes, 1350);
    assert.equal(report.summary.runMinutes, 1150);
    assert.equal(report.byDay.length, 4);
    assert.equal(report.byWeek.length, 1);
    assert.equal(report.byDay[3].oee, null, "a day without logs has no OEE");

    // Stoppages: #3 started before the period (60 min inside it, not a failure of this period);
    // #4 is open and runs until now (60 min); #5 is planned.
    assert.equal(report.openStops, 1);
    assert.equal(report.plannedStops.minutes, 120);
    assert.equal(report.plannedStops.count, 1);
    const breakdown = report.pareto.find((p) => p.key === "BREAKDOWN");
    assert.equal(breakdown?.minutes, 50 + 60 + 60);
    assert.equal(report.pareto[0].key, "BREAKDOWN");
    assert.equal(report.pareto[1].key, "NO_MATERIAL");
    assert.equal(report.reliability.failures, 2, "breakdowns that start in the period");
    assert.equal(report.reliability.closedFailures, 1);
    assert.equal(report.reliability.mttrMinutes, 50);
    assert.equal(report.reliability.mtbfMinutes, 575);
    assert.equal(report.topReasons[0].reason, "Raw material not issued");

    const mc1 = report.byMachine.find((m) => m.key === "m1");
    const mc2 = report.byMachine.find((m) => m.key === "m2");
    assert.ok(mc1 && mc2);
    assert.equal(mc1.breakdowns, 2);
    assert.equal(mc1.mainLoss?.category, "BREAKDOWN");
    assert.equal(mc2.mainLoss?.category, "NO_MATERIAL");
    assert.ok((mc2.oee ?? 1) < (mc1.oee ?? 0), "worst OEE first");
    assert.equal(report.byMachine[0].key, "m2");
    const shiftB = report.byShift.find((s) => s.key === "s2");
    assert.equal(shiftB?.downtimeMinutes, 0, "stoppages are not split by shift");
    assert.ok(report.notes.some((n) => n.includes("still open")));
  });

  it("explains an empty period and missing ideal times", () => {
    const empty = buildOeeReport({ from: "2026-12-01", to: "2026-12-07", logs: [], stops: [], now: ist("2026-12-24T12:00") });
    assert.equal(empty.summary.oee, null);
    assert.ok(empty.notes[0].startsWith("No production logs"));
    assert.equal(empty.reliability.mtbfMinutes, null);

    const noIdeal = buildOeeReport({
      from: "2026-12-21", to: "2026-12-21", now: ist("2026-12-24T12:00"),
      logs: [log({ idealCycleSeconds: 0 }), log({ id: 2, runMinutes: 200, totalQty: 600, goodQty: 600 })],
      stops: [], coverage: { expectedSlots: 6, loggedSlots: 2 },
    });
    assert.ok(noIdeal.notes.some((n) => n.includes("without an ideal cycle time")));
    assert.ok(noIdeal.notes.some((n) => n.includes("capped at 100 %")));
    assert.ok(noIdeal.notes.some((n) => n.includes("No downtime was recorded")));
    assert.ok(noIdeal.notes.some((n) => n.startsWith("4 of 6 scheduled machine-shifts")));
  });
});
