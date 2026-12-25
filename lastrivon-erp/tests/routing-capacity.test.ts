import assert from "node:assert/strict";
import { it } from "node:test";
import {
  BUCKET_BEFORE,
  BUCKET_LATER,
  BUCKET_PAST_DUE,
  BUCKET_UNSCHEDULED,
  availableHours,
  buildCapacityPlan,
  dailyCapacityHours,
  dayKey,
  describeMask,
  forwardSchedule,
  istDay,
  lateDays,
  makeCalendar,
  normaliseBatchQty,
  operationEstimatedHours,
  planningWeeks,
  remainingHours,
  resolveLoadWindow,
  routingStandard,
  spreadLoad,
  stationHoursPerDay,
  stepStandard,
  unionMasks,
  utilisationTone,
  weekdayIndex,
  workingDays,
} from "../src/lib/capacity";

const D = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const keys = (days: Date[]) => days.map(dayKey);
const near = (actual: number, expected: number, msg?: string) => assert.ok(Math.abs(actual - expected) < 1e-6, `${msg ?? "value"}: expected ${expected}, got ${actual}`);

it("standard time and cost per unit: setup spread over the batch, priced at the work-center rate", () => {
  const steps = [
    { setupMinutes: 30, runMinutesPerUnit: 6, queueMinutes: 30, costPerHour: 600 },
    { setupMinutes: 20, runMinutesPerUnit: 4, moveMinutes: 15, costPerHour: 900 },
  ];
  const std = routingStandard(steps, 10);
  // (30/10 + 6) = 9 min → 9/60 × 600 = ₹90; (20/10 + 4) = 6 min → 6/60 × 900 = ₹90
  assert.equal(std.steps[0].minutesPerUnit, 9);
  assert.equal(std.steps[0].costPerUnit, 90);
  assert.equal(std.steps[1].minutesPerUnit, 6);
  assert.equal(std.steps[1].costPerUnit, 90);
  assert.equal(std.minutesPerUnit, 15);
  assert.equal(std.hoursPerUnit, 0.25);
  assert.equal(std.costPerUnit, 180);
  assert.equal(std.setupMinutes, 50);
  assert.equal(std.runMinutesPerUnit, 10);
  // batch: (30 + 60) + (20 + 40) = 150 min; lead time adds queue 30 + move 15
  assert.equal(std.batchHours, 2.5);
  assert.equal(std.leadTimeHours, 3.25);
  assert.equal(std.unpricedSteps, 0);

  // A batch of one carries the whole setup: 36 min → ₹360 and 24 min → ₹360.
  const single = routingStandard(steps, 1);
  assert.equal(single.minutesPerUnit, 60);
  assert.equal(single.costPerUnit, 720);
  // Invalid batch sizes fall back to 1.
  assert.equal(normaliseBatchQty(0), 1);
  assert.equal(normaliseBatchQty(-5), 1);
  assert.equal(normaliseBatchQty("abc"), 1);
  assert.equal(routingStandard(steps, 0).costPerUnit, 720);

  // Step costs are rounded to paise and the total is their sum (1 min at ₹100/h = ₹1.67).
  const tiny = routingStandard([1, 2, 3].map(() => ({ setupMinutes: 0, runMinutesPerUnit: 1, costPerHour: 100 })), 1);
  assert.equal(tiny.costPerUnit, 5.01);
  assert.equal(tiny.steps.reduce((s, x) => s + x.costPerUnit, 0).toFixed(2), "5.01");
});

it("outsourced steps use the job-work rate; steps without any rate are flagged as unpriced", () => {
  const outsourced = stepStandard({ setupMinutes: 0, runMinutesPerUnit: 12, isOutsourced: true, outsourceRate: 85, costPerHour: 900 }, 10);
  assert.equal(outsourced.costBasis, "OUTSOURCE");
  assert.equal(outsourced.costPerUnit, 85);
  assert.equal(outsourced.unpriced, false);

  const noRate = stepStandard({ setupMinutes: 10, runMinutesPerUnit: 2, costPerHour: 0 }, 10);
  assert.equal(noRate.costBasis, "NONE");
  assert.equal(noRate.costPerUnit, 0);
  assert.equal(noRate.unpriced, true);

  const outsourcedNoRate = stepStandard({ setupMinutes: 0, runMinutesPerUnit: 0, isOutsourced: true, outsourceRate: null }, 1);
  assert.equal(outsourcedNoRate.unpriced, true, "an outsourced step with no rate understates the cost");

  const zero = stepStandard({ setupMinutes: 0, runMinutesPerUnit: 0, costPerHour: 0 }, 1);
  assert.equal(zero.unpriced, false, "a zero-time in-house step costs nothing and is not flagged");

  const std = routingStandard([
    { setupMinutes: 30, runMinutesPerUnit: 6, costPerHour: 900 },
    { setupMinutes: 10, runMinutesPerUnit: 2, costPerHour: null },
    { setupMinutes: 0, runMinutesPerUnit: 12, isOutsourced: true, outsourceRate: "85" },
  ], 10);
  assert.equal(std.costPerUnit, 135 + 0 + 85);
  assert.equal(std.unpricedSteps, 1);
  assert.equal(std.minutesPerUnit, 9 + 3 + 12);
});

it("jobcard operation estimate = (setup + run × qty) / 60 and remaining hours never go negative", () => {
  assert.equal(operationEstimatedHours(45, 6, 80), 8.75);
  assert.equal(operationEstimatedHours(30, 4, 80), 5.833);
  assert.equal(operationEstimatedHours("10", "2", "20"), 0.833);
  assert.equal(operationEstimatedHours(0, 12, 20), 4);
  assert.equal(operationEstimatedHours(null, undefined, 5), 0);
  assert.equal(remainingHours(5, 2), 3);
  assert.equal(remainingHours(2, 5), 0);
  assert.equal(remainingHours(null, null), 0);
});

it("working days skip Sundays (default mask), other non-working weekdays and holidays", () => {
  assert.equal(weekdayIndex(D("2026-12-28")), 0, "28 Dec 2026 is a Monday");
  assert.equal(weekdayIndex(D("2027-01-03")), 6, "3 Jan 2027 is a Sunday");
  const week = [D("2026-12-28"), D("2027-01-03")] as const;

  const plant = makeCalendar(null);
  assert.equal(plant.mask, "1111110");
  assert.deepEqual(keys(workingDays(week[0], week[1], plant)), ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);

  const withHoliday = makeCalendar("1111110", [D("2027-01-01")]);
  assert.equal(workingDays(week[0], week[1], withHoliday).length, 5);
  const monFri = makeCalendar("1111100", ["2027-01-01"]);
  assert.deepEqual(keys(workingDays(week[0], week[1], monFri)), ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31"]);
  assert.equal(workingDays(week[1], week[0], plant).length, 0, "reversed range is empty");
  assert.equal(makeCalendar("0000000").mask, "1111110", "a mask without working days falls back to the default");

  assert.equal(unionMasks(["1111100", "0000010"]), "1111110");
  assert.equal(unionMasks(["bad", null]), null);
  assert.equal(unionMasks([]), null);
  assert.equal(describeMask("1111110"), "Mon–Sat");
  assert.equal(describeMask("1111100"), "Mon–Fri");
  assert.equal(describeMask("1111111"), "Every day");
  assert.equal(describeMask("1010100"), "Mon, Wed, Fri");

  // Holiday rows hold UTC midnight of the IST day; an instant late in the UTC day is the next IST day.
  assert.equal(dayKey(istDay(new Date("2026-12-23T20:00:00.000Z"))), "2026-12-24");
  assert.equal(dayKey(istDay(new Date("2026-12-24T00:00:00.000Z"))), "2026-12-24");
});

it("capacity = hours/day × parallel stations × efficiency per working day", () => {
  assert.equal(dailyCapacityHours({ capacityHoursPerDay: 8, efficiencyPct: 85, parallelStations: 2 }), 13.6);
  assert.equal(dailyCapacityHours({ capacityHoursPerDay: 16, efficiencyPct: 100, parallelStations: 1 }), 16);
  assert.equal(dailyCapacityHours({ capacityHoursPerDay: 8, efficiencyPct: 85, parallelStations: 1.7 }), 6.8, "stations are whole machines");
  assert.equal(dailyCapacityHours({ capacityHoursPerDay: 8, efficiencyPct: 0, parallelStations: 3 }), 0);
  assert.equal(dailyCapacityHours({ capacityHoursPerDay: "8", efficiencyPct: "50", parallelStations: "2" }), 8);

  const wc = { capacityHoursPerDay: 8, efficiencyPct: 85, parallelStations: 2 };
  assert.equal(availableHours(wc, D("2026-12-28"), D("2027-01-03"), makeCalendar(null)), 81.6);
  assert.equal(availableHours(wc, D("2026-12-28"), D("2027-01-03"), makeCalendar(null, [D("2027-01-01")])), 68);
  // Scheduling a single job uses one station.
  assert.equal(stationHoursPerDay(wc), 6.8);
  assert.equal(stationHoursPerDay(null), 8);
  assert.equal(stationHoursPerDay({ capacityHoursPerDay: 0, efficiencyPct: 100, parallelStations: 1 }), 8, "no hours → fallback day");
});

it("load windows: operation plan, else jobcard start–end, else the due date; spread over working days from today", () => {
  const today = D("2026-12-24"); // Thursday
  const cal = makeCalendar(null);
  assert.equal(resolveLoadWindow({ plannedStart: D("2026-12-29"), plannedEnd: D("2026-12-30") }, { startDate: D("2026-12-01"), endDate: D("2027-01-10") }).source, "OPERATION");
  const swapped = resolveLoadWindow({ plannedStart: D("2026-12-30"), plannedEnd: D("2026-12-29") }, {});
  assert.equal(dayKey(swapped.start!), "2026-12-29");
  assert.equal(resolveLoadWindow({ plannedStart: D("2026-12-29") }, { startDate: D("2026-12-28"), endDate: D("2027-01-02") }).source, "JOBCARD");
  assert.equal(resolveLoadWindow({}, { endDate: D("2027-01-02") }).source, "DUE_DATE");
  assert.equal(resolveLoadWindow({}, { startDate: D("2027-01-02") }).source, "START_DATE");
  assert.equal(resolveLoadWindow({}, {}).source, "NONE");
  // Jobcard dates with a time of day count as their IST calendar day.
  const timed = resolveLoadWindow({}, { startDate: new Date("2026-12-27T19:00:00.000Z"), endDate: new Date("2026-12-29T07:55:00.000Z") });
  assert.equal(dayKey(timed.start!), "2026-12-28");

  // 12 h over Mon 28 Dec – Sat 2 Jan (6 working days) = 2 h a day.
  const even = spreadLoad(12, { start: D("2026-12-28"), end: D("2027-01-02"), source: "JOBCARD" }, today, cal);
  assert.equal(even.byDay.size, 6);
  for (const h of even.byDay.values()) near(h, 2);
  // A window that began before today only uses the days from today: Thu, Fri, Sat, Mon, Tue, Wed.
  const started = spreadLoad(12, { start: D("2026-12-21"), end: D("2026-12-30"), source: "JOBCARD" }, today, cal);
  assert.deepEqual([...started.byDay.keys()], ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-28", "2026-12-29", "2026-12-30"]);
  // Ended before today → past due; no dates → unscheduled; nothing to do → nothing.
  assert.equal(spreadLoad(6, { start: D("2026-12-10"), end: D("2026-12-20"), source: "JOBCARD" }, today, cal).pastDue, 6);
  assert.equal(spreadLoad(5, { start: null, end: null, source: "NONE" }, today, cal).unscheduled, 5);
  const none = spreadLoad(0, { start: D("2026-12-28"), end: D("2026-12-28"), source: "DUE_DATE" }, today, cal);
  assert.equal(none.byDay.size + none.pastDue + none.unscheduled, 0);
  // A Sunday due date lands on the Saturday before it…
  const sunday = spreadLoad(4, { start: D("2026-12-27"), end: D("2026-12-27"), source: "DUE_DATE" }, today, cal);
  assert.deepEqual([...sunday.byDay.entries()], [["2026-12-26", 4]]);
  // …unless that Saturday is already past: then the next working day.
  const sundayToday = spreadLoad(4, { start: D("2026-12-27"), end: D("2026-12-27"), source: "DUE_DATE" }, D("2026-12-27"), cal);
  assert.deepEqual([...sundayToday.byDay.entries()], [["2026-12-28", 4]]);
});

it("capacity plan: required vs available per work center per week, utilisation and overloaded cells", () => {
  const today = D("2026-12-24"); // Thursday; week 1 = 24–27 Dec, week 2 = 28 Dec – 3 Jan
  const holiday = [D("2027-01-01")];
  const weeks = planningWeeks(today, 2);
  assert.deepEqual(weeks.map((w) => [w.key, w.start, w.end]), [["2026-12-21", "2026-12-24", "2026-12-27"], ["2026-12-28", "2026-12-28", "2027-01-03"]]);
  assert.equal(planningWeeks(today, 99).length, 26);

  const base = { kind: "MACHINE", departmentId: null, departmentName: null };
  const wcA = { ...base, id: 1, code: "A", name: "A", isActive: true, capacityHoursPerDay: 8, efficiencyPct: 100, parallelStations: 1, calendar: makeCalendar(null, holiday) };
  const wcB = { ...base, id: 2, code: "B", name: "B", isActive: true, capacityHoursPerDay: 8, efficiencyPct: 50, parallelStations: 2, calendar: makeCalendar("1111100", holiday) };
  const wcC = { ...base, id: 3, code: "C", name: "C", isActive: false, capacityHoursPerDay: 8, efficiencyPct: 100, parallelStations: 1, calendar: makeCalendar(null) };
  const wcD = { ...base, id: 4, code: "D", name: "D", isActive: false, capacityHoursPerDay: 8, efficiencyPct: 100, parallelStations: 1, calendar: makeCalendar(null) };
  const w = (start: string | null, end: string | null, source: "JOBCARD" | "OPERATION" | "NONE" = "JOBCARD") => ({ start: start ? D(start) : null, end: end ? D(end) : null, source });
  const plan = buildCapacityPlan({
    today,
    weeks: 2,
    plantCalendar: makeCalendar(null, holiday),
    workCenters: [wcA, wcB, wcC, wcD],
    ops: [
      { id: 1, jobcardId: 10, workCenterId: 1, remainingHours: 30, window: w("2026-12-24", "2026-12-26") },
      { id: 2, jobcardId: 11, workCenterId: 1, remainingHours: 20, window: w("2026-12-28", "2027-01-02") },
      { id: 3, jobcardId: 12, workCenterId: 1, remainingHours: 6, window: w("2026-12-10", "2026-12-20") },
      { id: 4, jobcardId: 13, workCenterId: 1, remainingHours: 5, window: w(null, null, "NONE") },
      { id: 5, jobcardId: 14, workCenterId: 2, remainingHours: 10, window: w("2027-01-04", "2027-01-08") },
      { id: 6, jobcardId: 15, workCenterId: 2, remainingHours: 12, window: w("2026-12-31", "2027-01-05") },
      { id: 7, jobcardId: 16, workCenterId: null, remainingHours: 9, window: w("2026-12-24", "2026-12-26") },
      { id: 8, jobcardId: 17, workCenterId: 999, remainingHours: 50, window: w("2026-12-24", "2026-12-26") },
      { id: 9, jobcardId: 18, workCenterId: 4, remainingHours: 3, window: w("2026-12-24", "2026-12-24") },
    ],
  });
  assert.deepEqual(plan.rows.map((r) => r.code), ["A", "B", "D"], "inactive C without load is hidden; inactive D with load stays");

  const [a, b, d] = plan.rows;
  // A: 3 working days in week 1 (Thu–Sat) × 8 h = 24 h; 30 h due Thu–Sat → 125 %, overloaded.
  assert.deepEqual([a.cells[0].requiredHours, a.cells[0].availableHours, a.cells[0].utilisationPct, a.cells[0].overloaded, a.cells[0].workingDays], [30, 24, 125, true, 3]);
  // Week 2: Mon–Sat minus the 1 Jan holiday = 5 days → 40 h; 20 h → 50 %.
  assert.deepEqual([a.cells[1].requiredHours, a.cells[1].availableHours, a.cells[1].utilisationPct, a.cells[1].overloaded], [20, 40, 50, false]);
  assert.deepEqual([a.pastDueHours, a.unscheduledHours, a.laterHours, a.requiredHours, a.availableHours], [6, 5, 0, 50, 64]);
  assert.equal(a.utilisationPct, 78.1);
  assert.equal(a.peakUtilisationPct, 125);
  assert.equal(a.overloadedWeeks, 1);
  assert.equal(a.workingDaysLabel, "Mon–Sat");
  // B: 8 h × 50 % × 2 stations = 8 h/day on Mon–Fri. Week 1: Thu + Fri = 16 h; week 2: Mon–Thu (Fri holiday) = 32 h.
  assert.equal(b.dailyCapacityHours, 8);
  assert.deepEqual(b.cells.map((c) => c.availableHours), [16, 32]);
  // Op 6: 12 h over Thu 31 Dec, Mon 4 Jan, Tue 5 Jan → 4 h in week 2, 8 h after the horizon; op 5 entirely later.
  assert.deepEqual(b.cells.map((c) => c.requiredHours), [0, 4]);
  assert.equal(b.cells[1].utilisationPct, 12.5);
  assert.equal(b.laterHours, 18);
  assert.equal(b.workingDaysLabel, "Mon–Fri");
  // D is inactive: its load shows against zero capacity.
  assert.deepEqual([d.cells[0].requiredHours, d.cells[0].availableHours, d.cells[0].utilisationPct, d.cells[0].overloaded], [3, 0, null, true]);

  assert.deepEqual(plan.unassigned.cells.map((c) => c.requiredHours), [9, 0]);
  assert.equal(plan.unassigned.opCount, 1);
  assert.equal(plan.totals.requiredHours, 57);
  assert.equal(plan.totals.availableHours, 112);
  assert.equal(plan.totals.overloadedCells, 2);
  assert.equal(plan.totals.pastDueHours, 6);
  assert.equal(plan.totals.unscheduledHours, 5);
  assert.equal(plan.allocations.some((x) => x.opId === 8), false, "operations on work centers outside the list are skipped");
  const op6 = plan.allocations.filter((x) => x.opId === 6);
  assert.deepEqual(op6.map((x) => [x.bucket, x.hours]), [["2026-12-28", 4], [BUCKET_LATER, 8]]);
  assert.deepEqual(plan.allocations.filter((x) => x.opId === 3).map((x) => x.bucket), [BUCKET_PAST_DUE]);
  assert.deepEqual(plan.allocations.filter((x) => x.opId === 4).map((x) => x.bucket), [BUCKET_UNSCHEDULED]);

  assert.equal(utilisationTone(a.cells[0]), "over");
  assert.equal(utilisationTone(a.cells[1]), "ok");
  assert.equal(utilisationTone(b.cells[0]), "empty");
  assert.equal(utilisationTone({ requiredHours: 36, overloaded: false, utilisationPct: 90 }), "warn");
});

it("a plan that starts after today keeps 'past due' relative to today and does not squeeze earlier load into its first week", () => {
  const today = D("2026-12-24"); // Thursday
  const from = D("2026-12-30"); // Wednesday of the next week
  const weeks = planningWeeks(from, 2, today);
  assert.deepEqual(weeks.map((w) => [w.key, w.start, w.end]), [["2026-12-28", "2026-12-30", "2027-01-03"], ["2027-01-04", "2027-01-04", "2027-01-10"]]);
  assert.ok(!weeks[0].label.startsWith("This week"), "the first week is not the current week");
  assert.ok(planningWeeks(today, 1, today)[0].label.startsWith("This week"));

  const wc = { kind: "MACHINE", departmentId: null, departmentName: null, id: 1, code: "A", name: "A", isActive: true, capacityHoursPerDay: 8, efficiencyPct: 100, parallelStations: 1, calendar: makeCalendar(null) };
  const w = (start: string, end: string) => ({ start: D(start), end: D(end), source: "OPERATION" as const });
  const plan = buildCapacityPlan({
    today,
    from,
    weeks: 2,
    plantCalendar: makeCalendar(null),
    workCenters: [wc],
    ops: [
      // 14 h over Thu 24 – Thu 31 Dec (Mon–Sat): 24, 25, 26, 28, 29, 30, 31 = 7 days → 2 h a day, 5 of them before the plan start.
      { id: 1, jobcardId: 10, workCenterId: 1, remainingHours: 14, window: w("2026-12-24", "2026-12-31") },
      // Due before the plan start but after today: not past due.
      { id: 2, jobcardId: 11, workCenterId: 1, remainingHours: 6, window: w("2026-12-26", "2026-12-28") },
      // Ended before today: past due, whatever the plan start.
      { id: 3, jobcardId: 12, workCenterId: 1, remainingHours: 3, window: w("2026-12-10", "2026-12-20") },
      { id: 4, jobcardId: 13, workCenterId: null, remainingHours: 4, window: w("2026-12-24", "2026-12-25") },
    ],
  });
  assert.equal(plan.today, "2026-12-24");
  assert.equal(plan.from, "2026-12-30");
  const [a] = plan.rows;
  // Op 1: 2 h a day — 10 h before 30 Dec, 4 h (30 + 31 Dec) in week 1, nothing squeezed.
  assert.deepEqual(a.cells.map((c) => c.requiredHours), [4, 0]);
  assert.equal(a.beforeHours, 16, "op 1: 10 h + op 2: 6 h");
  assert.equal(a.pastDueHours, 3);
  // Week 1 counts its days from the plan start: Wed 30 Dec – Sat 2 Jan = 4 days.
  assert.deepEqual([a.cells[0].workingDays, a.cells[0].availableHours], [4, 32]);
  assert.equal(plan.totals.beforeHours, 16);
  assert.equal(plan.totals.pastDueHours, 3);
  assert.equal(plan.unassigned.beforeHours, 4);
  assert.deepEqual(plan.allocations.filter((x) => x.opId === 2).map((x) => [x.bucket, x.hours]), [[BUCKET_BEFORE, 6]]);
  assert.deepEqual(plan.allocations.filter((x) => x.opId === 3).map((x) => x.bucket), [BUCKET_PAST_DUE]);

  // A "from" on or before today is today.
  const same = buildCapacityPlan({ today, from: D("2026-12-01"), weeks: 1, plantCalendar: makeCalendar(null), workCenters: [wc], ops: [] });
  assert.equal(same.from, "2026-12-24");
  assert.equal(same.weeks[0].start, "2026-12-24");
});

it("forward schedule places steps one after another on working days, with queue and move time", () => {
  const cal = makeCalendar(null);
  const steps = forwardSchedule(D("2026-12-24"), [
    { hours: 12, hoursPerDay: 8, calendar: cal }, // Thu 8 h + Fri 4 h
    { hours: 2, hoursPerDay: 8, calendar: cal }, // Fri (6 h used)
    { hours: 8, hoursPerDay: 8, queueMinutes: 120, calendar: cal }, // queue fills Fri; Sat full day
    { hours: 1, hoursPerDay: 8, calendar: cal }, // Sunday skipped → Mon
    { hours: 0, hoursPerDay: 8, calendar: cal }, // zero-hour step sits on the same day
  ]);
  assert.deepEqual(steps.map((s) => [dayKey(s.start), dayKey(s.end)]), [
    ["2026-12-24", "2026-12-25"],
    ["2026-12-25", "2026-12-25"],
    ["2026-12-26", "2026-12-26"],
    ["2026-12-28", "2026-12-28"],
    ["2026-12-28", "2026-12-28"],
  ]);

  // A holiday on Friday 1 Jan pushes the second day to Saturday.
  const hol = makeCalendar(null, [D("2027-01-01")]);
  const [one] = forwardSchedule(D("2026-12-31"), [{ hours: 16, hoursPerDay: 8, calendar: hol }]);
  assert.deepEqual([dayKey(one.start), dayKey(one.end)], ["2026-12-31", "2027-01-02"]);
  // Starting on a Sunday begins on Monday; move time after a step delays the next one.
  const moved = forwardSchedule(D("2026-12-27"), [
    { hours: 4, hoursPerDay: 8, moveMinutes: 240, calendar: cal },
    { hours: 1, hoursPerDay: 8, calendar: cal },
  ]);
  assert.deepEqual(moved.map((s) => [dayKey(s.start), dayKey(s.end)]), [["2026-12-28", "2026-12-28"], ["2026-12-29", "2026-12-29"]]);

  assert.equal(lateDays(D("2027-01-02"), D("2026-12-31")), 2);
  assert.equal(lateDays(D("2026-12-30"), D("2026-12-31")), 0);
  assert.equal(lateDays(null, D("2026-12-31")), 0);
  assert.equal(lateDays(D("2026-12-30"), null), 0);
});
