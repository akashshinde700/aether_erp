import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

/*
 * Round 3 · A7 productionPlanner: finite-capacity scheduler, commit, manual plan, load view and the
 * routing re-plan guard. Database built from prisma/migrations only (no seed); the plan week is
 * Monday 7 Jan 2030 (IST), with a plant shift 09:00–17:00 Monday to Saturday and a holiday on
 * Wednesday 9 Jan.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null>): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 0, body: null };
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
  assert.ok(result.body?.error, "an error message");
  if (pattern) assert.match(String(result.body.error), pattern);
}
async function rejects(promise: Promise<unknown>, status: number, pattern?: RegExp): Promise<void> {
  try {
    await promise;
  } catch (error) {
    const e = error as { status?: number; message?: string };
    assert.equal(e.status, status, e.message);
    if (pattern) assert.match(String(e.message), pattern);
    return;
  }
  assert.fail(`Expected a ${status} rejection`);
}

const MON = "2030-01-07", TUE = "2030-01-08", WED = "2030-01-09", THU = "2030-01-10", FRI = "2030-01-11", SAT = "2030-01-12";
const IST = 330 * 60_000;
/** Instant of an IST wall-clock time. */
const T = (day: string, hhmm: string) => Date.parse(`${day}T${hhmm}:00.000Z`) - IST;
const isoAt = (day: string, hhmm: string) => new Date(T(day, hhmm)).toISOString();
const NOW = T(MON, "06:00");

describe("A7 production planner", () => {
  let db: TestDb;
  let sched: typeof import("../src/lib/scheduler");
  let planner: typeof import("../src/server/api/planner");
  let ext: typeof import("../src/server/api/ext/planner")["plannerExt"];
  let guard: typeof import("../src/server/api/ext/plannerGuard")["plannerGuardExt"];
  const u = {} as Record<"admin" | "mgr" | "staff" | "pe" | "pe2" | "dh" | "op", SessionUser>;
  const m = {} as Record<"M1" | "M2" | "M3" | "M4" | "M5" | "M6" | "M7", number>;
  const wc = {} as Record<"A" | "B" | "C", number>;
  let jcSeq = 0;
  const fakeReq = (url = "http://localhost/api/x") => ({ nextUrl: new URL(url) }) as unknown as import("next/server").NextRequest;

  type OpSpec = { seq: number; name: string; hours?: number | null; machine?: keyof typeof m | null; wc?: keyof typeof wc | null; status?: "NOT_STARTED" | "IN_PROGRESS" };
  async function jobcard(spec: { priority?: "LOW" | "MEDIUM" | "HIGH" | "URGENT"; endDate?: string; startDate?: string; pe?: number | null; ops: OpSpec[] }) {
    jcSeq += 1;
    const number = `JC-T-${String(jcSeq).padStart(4, "0")}`;
    const jc = await db.prisma.jobcard.create({
      data: {
        number, date: new Date(`${MON}T00:00:00.000Z`), itemDescription: `Planner job ${jcSeq}`, qtyOrdered: 10, status: "DRAFT",
        priority: spec.priority ?? "MEDIUM", projectEngineerId: spec.pe ?? null,
        endDate: spec.endDate ? new Date(`${spec.endDate}T00:00:00.000Z`) : null,
        startDate: spec.startDate ? new Date(`${spec.startDate}T00:00:00.000Z`) : null,
      },
    });
    const ops = [];
    for (const o of spec.ops) {
      ops.push(await db.prisma.jobcardOperation.create({
        data: {
          jobcardId: jc.id, sequence: o.seq, processName: o.name, estimatedHours: o.hours === undefined ? 1 : o.hours,
          machineId: o.machine ? m[o.machine] : null, workCenterId: o.wc ? wc[o.wc] : o.machine && ["M1", "M2", "M3"].includes(o.machine) ? wc.A : null,
          status: o.status ?? "NOT_STARTED",
        },
      }));
    }
    return { ...jc, ops };
  }
  /** A machine of its own (no work centre), so a test's bookings cannot collide with earlier tests. */
  const freshMachine = async (code: string) => (await db.prisma.machine.create({ data: { code, name: `Machine ${code}`, status: "ACTIVE" } })).id;
  async function rawJobcard(ops: { seq: number; name: string; hours: number; machineId: number }[], priority: "LOW" | "MEDIUM" | "HIGH" | "URGENT" = "MEDIUM") {
    jcSeq += 1;
    const jc = await db.prisma.jobcard.create({
      data: { number: `JC-T-${String(jcSeq).padStart(4, "0")}`, date: new Date(`${MON}T00:00:00.000Z`), itemDescription: `Planner job ${jcSeq}`, qtyOrdered: 10, status: "DRAFT", priority },
    });
    const rows = [];
    for (const o of ops) {
      rows.push(await db.prisma.jobcardOperation.create({ data: { jobcardId: jc.id, sequence: o.seq, processName: o.name, estimatedHours: o.hours, machineId: o.machineId } }));
    }
    return { ...jc, ops: rows };
  }
  const preview = (ids: number[] | undefined, user: SessionUser = u.admin, extra: Record<string, unknown> = {}) =>
    planner.scheduleJobcards({ jobcardIds: ids, from: MON, horizonDays: 21, ...extra }, { user, now: NOW });
  const proposal = (p: Awaited<ReturnType<typeof preview>>, opId: number) => {
    const hit = p.proposals.find((x) => x.operationId === opId);
    assert.ok(hit, `operation ${opId} is proposed: ${JSON.stringify(p.issues)}`);
    return hit!;
  };
  const commit = (p: Awaited<ReturnType<typeof preview>>, user: SessionUser = u.admin, only?: number[]) =>
    call(planner.commitSchedule({
      from: p.from,
      proposals: p.proposals.filter((x) => !only || only.includes(x.operationId)).map((x) => ({ operationId: x.operationId, plannedStart: x.plannedStart, plannedEnd: x.plannedEnd, resourceKey: x.resourceKey })),
    }, user, db.prisma, NOW));
  const planOp = (opId: number, body: Record<string, unknown>, user: SessionUser = u.admin) => call(planner.planOperation(opId, body, user, db.prisma, NOW));

  before(async () => {
    db = await setupPrismaTestDb();
    sched = await import("../src/lib/scheduler");
    planner = await import("../src/server/api/planner");
    ext = (await import("../src/server/api/ext/planner")).plannerExt;
    guard = (await import("../src/server/api/ext/plannerGuard")).plannerGuardExt;
    const roles: [keyof typeof u, SessionUser["role"]][] = [
      ["admin", "ADMIN"], ["mgr", "MANAGER"], ["staff", "STAFF"], ["pe", "PROJECT_ENGINEER"], ["pe2", "PROJECT_ENGINEER"], ["dh", "DEPARTMENT_HEAD"], ["op", "OPERATOR"],
    ];
    for (const [key, role] of roles) {
      const row = await db.prisma.user.create({ data: { email: `${key}@planner.test`, name: `Planner ${key}`, passwordHash: "unused", role } });
      u[key] = { id: row.id, email: row.email, name: row.name, role };
    }
    wc.A = (await db.prisma.workCenter.create({ data: { code: "WC-A", name: "Machining cell", capacityHoursPerDay: 8, parallelStations: 3 } })).id;
    wc.B = (await db.prisma.workCenter.create({ data: { code: "WC-B", name: "Fitting bench", capacityHoursPerDay: 8, parallelStations: 2, kind: "LABOUR" } })).id;
    wc.C = (await db.prisma.workCenter.create({ data: { code: "WC-C", name: "Half-day oven", capacityHoursPerDay: 4, parallelStations: 1 } })).id;
    for (const [code, wcId, status] of [
      ["M1", wc.A, "ACTIVE"], ["M2", wc.A, "ACTIVE"], ["M3", wc.A, "ACTIVE"], ["M4", null, "ACTIVE"], ["M5", null, "RETIRED"], ["M6", null, "ACTIVE"], ["M7", null, "ACTIVE"],
    ] as const) {
      m[code] = (await db.prisma.machine.create({ data: { code, name: `Machine ${code}`, workCenterId: wcId, status } })).id;
    }
    await db.prisma.shift.create({ data: { code: "G", name: "General", startTime: "09:00", endTime: "17:00", breakMinutes: 0, daysMask: "1111110" } });
    await db.prisma.shift.create({ data: { code: "OFF", name: "Inactive night", startTime: "22:00", endTime: "06:00", daysMask: "1111111", isActive: false } });
    await db.prisma.holiday.create({ data: { date: new Date(`${WED}T00:00:00.000Z`), name: "Plant holiday" } });
    // M4: open breakdown since Sunday 20:00. M6: maintenance window Monday 11:00–13:00 (closed). M7: open maintenance from Thursday 10:00.
    await db.prisma.machineDowntime.create({ data: { machineId: m.M4, startAt: new Date(T("2030-01-06", "20:00")), endAt: null, category: "BREAKDOWN", reason: "Spindle seized" } });
    await db.prisma.machineDowntime.create({ data: { machineId: m.M6, startAt: new Date(T(MON, "11:00")), endAt: new Date(T(MON, "13:00")), minutes: 120, category: "PLANNED_MAINTENANCE", isPlanned: true, reason: "Oil change" } });
    await db.prisma.machineDowntime.create({ data: { machineId: m.M7, startAt: new Date(T(THU, "10:00")), endAt: null, category: "PLANNED_MAINTENANCE", isPlanned: true, reason: "Annual overhaul" } });
  });

  after(async () => {
    await db?.cleanup();
  });

  it("calendar maths: shift windows with breaks, default day, holidays, daily cap and downtime", () => {
    const shift = { startTime: "06:00", endTime: "14:00", breakMinutes: 30, daysMask: "1111110" };
    const w = sched.shiftDayWindows(MON, shift);
    assert.deepEqual(w.map((x) => [sched.istInputValue(x.start), sched.istInputValue(x.end)]), [
      [`${MON}T06:00`, `${MON}T09:45`], [`${MON}T10:15`, `${MON}T14:00`],
    ], "the break is taken in the middle of the shift");
    const night = sched.shiftDayWindows(MON, { startTime: "22:00", endTime: "06:00", breakMinutes: 0, daysMask: "1111111" });
    assert.equal(sched.istInputValue(night[0].end), `${TUE}T06:00`, "a night shift runs into the next day");

    const holidays = new Set([WED]);
    const week = sched.buildWindows({ shifts: [], holidays, dailyCapMinutes: null, blocked: [] }, T(MON, "00:00"), T(SAT, "23:59"));
    assert.deepEqual(week.map((x) => sched.istInputValue(x.start)), [`${MON}T09:00`, `${TUE}T09:00`, `${THU}T09:00`, `${FRI}T09:00`, `${SAT}T09:00`],
      "no shift: Monday to Saturday from 09:00, holiday skipped");
    assert.equal(week[0].end - week[0].start, 8 * 3_600_000);

    const capped = sched.buildWindows({ shifts: [shift], holidays: new Set(), dailyCapMinutes: 300, blocked: [] }, T(MON, "00:00"), T(MON, "23:00"));
    assert.deepEqual(capped.map((x) => [sched.istInputValue(x.start), sched.istInputValue(x.end)]), [[`${MON}T06:00`, `${MON}T09:45`], [`${MON}T10:15`, `${MON}T11:30`]],
      "the daily cap keeps the first hours of the day");
    const cut = sched.buildWindows({ shifts: [], holidays: new Set(), dailyCapMinutes: null, blocked: [{ start: T(MON, "11:00"), end: T(MON, "13:00") }, { start: T(TUE, "15:00"), end: Number.POSITIVE_INFINITY }] }, T(MON, "00:00"), T(THU, "23:00"));
    assert.deepEqual(cut.map((x) => [sched.istInputValue(x.start), sched.istInputValue(x.end)]), [
      [`${MON}T09:00`, `${MON}T11:00`], [`${MON}T13:00`, `${MON}T17:00`], [`${TUE}T09:00`, `${TUE}T15:00`],
    ], "closed downtime is cut out; an open one ends the calendar");
    assert.equal(sched.addWorkingTime(cut, T(MON, "10:00"), 4 * 3_600_000), T(MON, "16:00"), "one hour before the stoppage, three after it");
    assert.equal(sched.addWorkingTime(cut, T(TUE, "14:00"), 2 * 3_600_000), null, "no working time after the open stoppage");
    assert.equal(sched.snapForward(cut, T(MON, "11:30")), T(MON, "13:00"));
    assert.equal(sched.workingTimeBetween(cut, T(MON, "00:00"), T(TUE, "00:00")), 6 * 3_600_000);
    assert.equal(sched.maxConcurrency([{ start: 0, end: 10 }, { start: 5, end: 15 }, { start: 10, end: 20 }], { start: 0, end: 20 }), 2, "touching intervals do not overlap");
    assert.equal(sched.operationMinutes(null), 60, "no estimate: 1 h");
    assert.equal(sched.operationMinutes(0), 60);
    assert.equal(sched.operationMinutes(2.5), 150);
    assert.equal(sched.remainingMinutes(3, 1), 120);
    assert.equal(sched.dailyCapMinutes(16, 85), 816);
    assert.equal(sched.parsePlannerDateTime(`${MON}T09:00`), T(MON, "09:00"), "a zone-less date-time is IST");
    assert.equal(sched.parsePlannerDateTime("2030-02-30T09:00"), null);
    assert.equal(sched.fmtIstDateTime(T(MON, "09:05")), "07-01-2030 09:05");
  });

  it("no double booking: priority order, gap after committed work, commit writes the schedule, overlap 409", async () => {
    const j1 = await jobcard({ priority: "HIGH", endDate: FRI, ops: [{ seq: 10, name: "Turning", hours: 4, machine: "M1" }] });
    const j2 = await jobcard({ priority: "MEDIUM", ops: [{ seq: 10, name: "Facing", hours: 4, machine: "M1" }] });
    const p = await preview([j2.id, j1.id]);
    assert.equal(p.from, isoAt(MON, "06:00"), "a past day start becomes now");
    const a = proposal(p, j1.ops[0].id), b = proposal(p, j2.ops[0].id);
    assert.equal(a.plannedStart, isoAt(MON, "09:00"), "the high-priority job goes first");
    assert.equal(a.plannedEnd, isoAt(MON, "13:00"));
    assert.equal(b.plannedStart, isoAt(MON, "13:00"), "the second job waits for the machine");
    assert.equal(b.plannedEnd, isoAt(MON, "17:00"));
    assert.equal(a.resourceKey, `M:${m.M1}`);
    assert.equal(a.resourceCode, "M1");
    assert.equal(p.jobcards.find((j) => j.id === j1.id)?.late, false);
    assert.equal(await db.prisma.jobcardOperation.count({ where: { plannedStart: { not: null } } }), 0, "a preview writes nothing");

    const res = ok(await commit(p));
    assert.equal(res.committed, 2);
    const stored = await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: j1.ops[0].id } });
    assert.equal(stored.plannedStart?.toISOString(), isoAt(MON, "09:00"));
    assert.equal(stored.plannedEnd?.toISOString(), isoAt(MON, "13:00"));
    const jc1 = await db.prisma.jobcard.findUniqueOrThrow({ where: { id: j1.id } });
    assert.equal(jc1.scheduleCommittedAt?.getTime(), NOW);
    assert.equal(jc1.scheduleCommittedById, u.admin.id);
    const auditRow = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "COMMIT_SCHEDULE", entity: "Jobcard", entityId: j1.id } });
    assert.equal(auditRow.userId, u.admin.id);
    assert.match(String(auditRow.details), /"after":\{"start":"2030-01-07T03:30:00.000Z"/);
    assert.equal(await db.prisma.jobcardNote.count({ where: { jobcardId: j1.id, kind: "SCHEDULE" } }), 1);

    // A later job only finds the next free slot; committed work is never moved.
    const j3 = await jobcard({ priority: "LOW", ops: [{ seq: 10, name: "Chamfer", hours: 2, machine: "M1" }] });
    const p3 = await preview([j3.id]);
    const c = proposal(p3, j3.ops[0].id);
    assert.equal(c.plannedStart, isoAt(TUE, "09:00"));
    assert.equal(c.plannedEnd, isoAt(TUE, "11:00"));
    assert.ok(p3.bookings.some((x) => x.operationId === j1.ops[0].id && x.kind === "COMMITTED"), "committed work is shown as a booking");

    // A crafted proposal on top of committed work is refused, and nothing is written.
    rejected(await call(planner.commitSchedule({ from: p3.from, proposals: [{ operationId: j3.ops[0].id, plannedStart: isoAt(MON, "10:00"), plannedEnd: isoAt(MON, "12:00") }] }, u.admin, db.prisma, NOW)),
      409, /overlaps JC-T-0001\/10 Turning/);
    assert.equal((await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: j3.ops[0].id } })).plannedStart, null);
    assert.equal((await db.prisma.jobcard.findUniqueOrThrow({ where: { id: j3.id } })).scheduleCommittedAt, null, "a refused commit rolls back");
    // Two proposals that collide with each other are refused too.
    const j3b = await jobcard({ ops: [{ seq: 10, name: "Spot face", hours: 1, machine: "M1" }] });
    rejected(await call(planner.commitSchedule({ from: p3.from, proposals: [
      { operationId: j3.ops[0].id, plannedStart: isoAt(TUE, "09:00"), plannedEnd: isoAt(TUE, "11:00") },
      { operationId: j3b.ops[0].id, plannedStart: isoAt(TUE, "10:00"), plannedEnd: isoAt(TUE, "11:00") },
    ] }, u.admin, db.prisma, NOW)), 409, /overlaps JC-T-0003\/10 Chamfer/);
    ok(await commit(p3));

    // Load view: hours booked against hours available, machine and its work centre.
    const load = await planner.plannerLoad(u.admin, { from: MON, to: TUE }, db.prisma, NOW);
    const m1 = load.rows.find((r) => r.key === `M:${m.M1}`)!;
    assert.deepEqual(m1.cells.map((x) => [x.date, x.availableHours, x.bookedHours, x.utilisationPct]), [[MON, 8, 8, 100], [TUE, 8, 2, 25]]);
    const wcA = load.rows.find((r) => r.key === `W:${wc.A}`)!;
    assert.equal(wcA.cells[0].availableHours, 24, "three stations × 8 h");
    assert.equal(wcA.cells[0].bookedHours, 8, "machine work counts against its work centre");
    assert.equal(load.committedJobcards, 3);
    assert.equal(load.rows.find((r) => r.key === `M:${m.M4}`)?.state, "DOWN");
    assert.equal(load.rows.find((r) => r.key === `M:${m.M5}`), undefined, "retired machines without work are left out");
    assert.ok(load.unplanned.operations >= 1, "j3b is still unplanned");
    assert.equal(load.days[0].label, "Mon 7 Jan");
  });

  it("sequence order, parallel groups and work-centre stations", async () => {
    const j4 = await jobcard({
      ops: [
        { seq: 10, name: "Rough turn", hours: 2, machine: "M2" },
        { seq: 10, name: "Drill", hours: 3, machine: "M3" },
        { seq: 20, name: "Finish turn", hours: 1, machine: "M2" },
        { seq: 30, name: "Deburr", hours: 1, wc: "B" },
      ],
    });
    const p = await preview([j4.id]);
    const [rough, drill, finish, deburr] = j4.ops.map((o) => proposal(p, o.id));
    assert.equal(rough.plannedStart, isoAt(MON, "09:00"));
    assert.equal(drill.plannedStart, isoAt(MON, "09:00"), "the same sequence runs in parallel");
    assert.equal(rough.plannedEnd, isoAt(MON, "11:00"));
    assert.equal(drill.plannedEnd, isoAt(MON, "12:00"));
    assert.equal(finish.plannedStart, isoAt(MON, "12:00"), "the next group waits for the whole group");
    assert.equal(deburr.plannedStart, isoAt(MON, "13:00"));
    assert.equal(deburr.resourceKind, "WORK_CENTER");

    const j11 = await jobcard({ ops: [1, 2, 3].map((i) => ({ seq: 10, name: `Fit ${i}`, hours: 4, wc: "B" as const })) });
    const p11 = await preview([j11.id]);
    const starts = j11.ops.map((o) => proposal(p11, o.id).plannedStart).sort();
    assert.deepEqual(starts, [isoAt(MON, "09:00"), isoAt(MON, "09:00"), isoAt(MON, "13:00")], "two parallel stations, the third job waits");

    // A commit that breaks the sequence (tampered or stale) is refused.
    rejected(await call(planner.commitSchedule({ from: p.from, proposals: [
      { operationId: j4.ops[0].id, plannedStart: rough.plannedStart, plannedEnd: rough.plannedEnd },
      { operationId: j4.ops[2].id, plannedStart: isoAt(MON, "10:00"), plannedEnd: isoAt(MON, "11:00") },
    ] }, u.admin, db.prisma, NOW)), 422, /JC-T-0005\/20 Finish turn would start at 07-01-2030 10:00, before JC-T-0005\/10 Rough turn finishes/);
  });

  it("holidays, the work-centre daily cap and the late flag", async () => {
    const j5 = await jobcard({ endDate: TUE, ops: [{ seq: 10, name: "Stress relieve", hours: 10, wc: "C" }] });
    const p = await preview([j5.id]);
    const x = proposal(p, j5.ops[0].id);
    assert.equal(x.plannedStart, isoAt(MON, "09:00"));
    assert.equal(x.plannedEnd, isoAt(THU, "11:00"), "4 h Monday + 4 h Tuesday, Wednesday holiday, 2 h Thursday");
    const s = p.jobcards.find((j) => j.id === j5.id)!;
    assert.equal(s.late, true);
    assert.equal(s.lateDays, 2);
    assert.equal(s.plannedFinish, isoAt(THU, "11:00"));

    // A jobcard start date holds its first operation back.
    const later = await jobcard({ startDate: FRI, ops: [{ seq: 10, name: "Late start", hours: 1, wc: "C" }] });
    assert.equal(proposal(await preview([later.id]), later.ops[0].id).plannedStart, isoAt(FRI, "09:00"));
  });

  it("planned downtime is subtracted from the machine calendar", async () => {
    const j6 = await jobcard({ ops: [{ seq: 10, name: "Grind", hours: 4, machine: "M6" }] });
    const x = proposal(await preview([j6.id]), j6.ops[0].id);
    assert.equal(x.plannedStart, isoAt(MON, "09:00"));
    assert.equal(x.plannedEnd, isoAt(MON, "15:00"), "two hours before and two after the 11:00–13:00 maintenance window");
    const load = await planner.plannerLoad(u.admin, { from: MON, to: MON }, db.prisma, NOW);
    assert.equal(load.rows.find((r) => r.key === `M:${m.M6}`)?.cells[0].availableHours, 6);
  });

  it("unavailable machines are refused: open downtime, maintenance ahead, retired", async () => {
    const j7 = await jobcard({ ops: [{ seq: 10, name: "Bore", hours: 2, machine: "M4" }, { seq: 20, name: "Hone", hours: 1, machine: "M2" }] });
    const j8 = await jobcard({ priority: "HIGH", ops: [{ seq: 10, name: "Mill slot", hours: 2, machine: "M7" }] });
    const j8b = await jobcard({ ops: [{ seq: 10, name: "Long mill", hours: 20, machine: "M7" }] });
    const j9 = await jobcard({ ops: [{ seq: 10, name: "Old lathe", hours: 1, machine: "M5" }] });
    const p = await preview([j7.id, j8.id, j8b.id, j9.id]);
    const issue = (opId: number) => p.issues.find((i) => i.operationId === opId);
    assert.equal(p.proposals.some((x) => x.jobcardId === j7.id), false);
    assert.equal(issue(j7.ops[0].id)?.status, 422);
    assert.match(issue(j7.ops[0].id)!.reason, /^Machine M4 is down \(breakdown\) since 06-01-2030 20:00: Spindle seized — close the downtime record or plan the operation on another machine$/);
    assert.match(issue(j7.ops[1].id)!.reason, /Waits for JC-T-0010\/10 Bore, which could not be scheduled/);
    const fits = proposal(p, j8.ops[0].id);
    assert.equal(fits.plannedStart, isoAt(MON, "09:00"), "work that ends before the maintenance starts is planned");
    assert.equal(issue(j8b.ops[0].id)?.status, 422);
    assert.match(issue(j8b.ops[0].id)!.reason, /Machine M7 is under planned maintenance from 10-01-2030 10:00: Annual overhaul.*does not fit before it/);
    assert.match(issue(j9.ops[0].id)!.reason, /Machine M5 is retired/);
    assert.equal(p.resources.find((r) => r.key === `M:${m.M5}`)?.unavailable?.includes("retired"), true);

    // Commit refuses a crafted proposal on the broken-down machine.
    rejected(await call(planner.commitSchedule({ from: p.from, proposals: [{ operationId: j7.ops[0].id, plannedStart: isoAt(MON, "09:00"), plannedEnd: isoAt(MON, "11:00") }] }, u.admin, db.prisma, NOW)),
      422, /Machine M4 is down/);
    ok(await commit(p, u.admin, [j8.ops[0].id]));

    // A jobcard planned in full loses the stale (round-2 day) dates of operations that could not be placed.
    const j12 = await jobcard({ ops: [{ seq: 10, name: "Saw", hours: 1, machine: "M2" }, { seq: 10, name: "Old saw", hours: 1, machine: "M5" }] });
    await db.prisma.jobcardOperation.update({ where: { id: j12.ops[1].id }, data: { plannedStart: new Date(`${MON}T00:00:00.000Z`), plannedEnd: new Date(`${TUE}T00:00:00.000Z`) } });
    const p12 = await preview([j12.id]);
    assert.match(p12.issues.find((i) => i.operationId === j12.ops[1].id)!.reason, /retired/);
    const c12 = ok(await commit(p12));
    assert.equal(c12.jobcards[0].unplanned, 1);
    const stale = await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: j12.ops[1].id } });
    assert.equal(stale.plannedStart, null);
    assert.equal(stale.plannedEnd, null);
    const trail12 = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "COMMIT_SCHEDULE", entityId: j12.id } });
    assert.match(String(trail12.details), /"unplanned":\[\{"id":\d+,"sequence":10,"before":\{"start":"2030-01-07T00:00:00.000Z"/);
    // The manual plan refuses unavailable machines too.
    rejected(await planOp(j8.ops[0].id, { plannedStart: `${MON}T13:00`, machineId: m.M4 }), 422, /Machine M4 is down/);
    rejected(await planOp(j8.ops[0].id, { plannedStart: `${MON}T13:00`, machineId: m.M5 }), 422, /retired/);
    rejected(await planOp(j8.ops[0].id, { plannedStart: `${THU}T09:00`, plannedEnd: `${THU}T11:00` }), 422, /M7 is under planned maintenance/);

    // Shared helpers for other modules.
    const state = await planner.machineAvailability(m.M4, db.prisma, T(MON, "12:00"));
    assert.equal(state.available, false);
    assert.equal(state.state, "DOWN");
    assert.equal((await planner.machineAvailability(m.M7, db.prisma, T(MON, "12:00"))).available, true, "maintenance has not started yet");
    assert.equal((await planner.machineAvailability(m.M7, db.prisma, T(THU, "12:00"))).state, "MAINTENANCE");
    await rejects(planner.assertMachinePlannable(m.M7, { start: T(THU, "09:00"), end: T(THU, "11:00") }, db.prisma), 422, /planned maintenance/);
    await planner.assertMachinePlannable(m.M7, { start: T(MON, "09:00"), end: T(MON, "11:00") }, db.prisma);
    await rejects(planner.assertMachinePlannable(m.M5, { start: T(MON, "09:00"), end: T(MON, "10:00") }, db.prisma), 422, /retired/);
  });

  it("manual plan: overlap 409, free slot, working-time snap, clear, and the state rules", async () => {
    const [j1, j2] = await db.prisma.jobcard.findMany({ where: { number: { in: ["JC-T-0001", "JC-T-0002"] } }, orderBy: { number: "asc" }, include: { operations: true } });
    const op2 = j2.operations[0];
    rejected(await planOp(op2.id, { plannedStart: `${MON}T10:00` }), 409, /JC-T-0002\/10 Facing on M1 \(07-01-2030 10:00 to 07-01-2030 14:00\) overlaps JC-T-0001\/10 Turning/);
    const moved = ok(await planOp(op2.id, { plannedStart: `${FRI}T09:00`, reason: "Customer pulled in another order" }));
    assert.equal(moved.operation.plannedStart, isoAt(FRI, "09:00"));
    assert.equal(moved.operation.plannedEnd, isoAt(FRI, "13:00"), "end from the estimate on the machine calendar");
    const stored = await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: op2.id } });
    assert.equal(stored.plannedEnd?.toISOString(), isoAt(FRI, "13:00"));
    const trail = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "PLAN_OPERATION", entity: "JobcardOperation", entityId: op2.id } });
    assert.match(String(trail.details), /Customer pulled in another order/);
    assert.match(String(trail.details), /"before":\{"start":"2030-01-07T07:30:00.000Z"/);

    // Outside working time the start moves to the next shift (Saturday 18:00 → Monday 09:00).
    const snapped = ok(await planOp(op2.id, { plannedStart: `${SAT}T18:00` }));
    assert.equal(snapped.operation.plannedStart, isoAt("2030-01-14", "09:00"));
    assert.match(snapped.warnings[0], /outside working time/);
    // An explicit end that holds less working time than the estimate is a warning, not an error.
    const tight = ok(await planOp(op2.id, { plannedStart: `${FRI}T09:00`, plannedEnd: `${FRI}T11:00` }));
    assert.match(tight.warnings.join(" "), /holds 2 h of working time on M1 · Machine M1; the estimate is 4 h/);

    // Only committed schedules are adjusted here; started work is not moved.
    const loose = await jobcard({ ops: [{ seq: 10, name: "Loose", hours: 1, machine: "M3" }] });
    rejected(await planOp(loose.ops[0].id, { plannedStart: `${TUE}T09:00` }), 409, /no committed finite schedule yet/);
    await db.prisma.jobcardOperation.update({ where: { id: j1.operations[0].id }, data: { status: "IN_PROGRESS" } });
    rejected(await planOp(j1.operations[0].id, { plannedStart: `${TUE}T09:00` }), 409, /in progress/);
    await db.prisma.jobcardOperation.update({ where: { id: j1.operations[0].id }, data: { status: "NOT_STARTED" } });
    rejected(await planOp(op2.id, { plannedStart: "2029-12-31T09:00" }, u.admin), 422, /before today/);
    rejected(await planOp(op2.id, {}), 400, /Planned start is required/);
    // The operation of another work centre's machine is refused.
    const bench = await jobcard({ ops: [{ seq: 10, name: "Bench", hours: 1, wc: "B" }] });
    ok(await commit(await preview([bench.id])));
    rejected(await planOp(bench.ops[0].id, { plannedStart: `${TUE}T13:00`, machineId: m.M1 }), 422, /belongs to work centre WC-A/);

    // Clear takes the operation out of the schedule.
    const cleared = ok(await planOp(op2.id, { clear: true }));
    assert.equal(cleared.operation.plannedStart, null);
    assert.equal((await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: op2.id } })).plannedStart, null);
    assert.ok(await db.prisma.auditLog.findFirst({ where: { action: "UNPLAN_OPERATION", entityId: op2.id } }));
  });

  it("commit refuses operations that started after the preview", async () => {
    const j10 = await jobcard({ ops: [{ seq: 10, name: "Thread", hours: 1, machine: "M3" }] });
    const p = await preview([j10.id]);
    proposal(p, j10.ops[0].id);
    await db.prisma.jobcardOperation.update({ where: { id: j10.ops[0].id }, data: { status: "IN_PROGRESS", startedAt: new Date(NOW) } });
    rejected(await commit(p), 409, /JC-T-\d{4}\/10 Thread is in progress — it changed after the preview/);
    await db.prisma.jobcardOperation.update({ where: { id: j10.ops[0].id }, data: { status: "COMPLETED", completedAt: new Date(NOW) } });
    rejected(await commit(p), 409, /is completed — it changed after the preview/);
    // A resource change after the preview is refused as well.
    const j10b = await jobcard({ ops: [{ seq: 10, name: "Knurl", hours: 1, machine: "M3" }] });
    const pb = await preview([j10b.id]);
    await db.prisma.jobcardOperation.update({ where: { id: j10b.ops[0].id }, data: { machineId: m.M2 } });
    rejected(await commit(pb), 409, /moved to another machine or work centre after the preview/);
    // A stale preview cannot be committed.
    rejected(await call(planner.commitSchedule({ from: new Date(NOW - 13 * 3_600_000).toISOString(), proposals: [{ operationId: j10b.ops[0].id, plannedStart: isoAt(TUE, "09:00"), plannedEnd: isoAt(TUE, "10:00") }] }, u.admin, db.prisma, NOW)),
      409, /more than 12 hours old/);
  });

  it("work in progress holds its machine; default mode fills committed jobcards and plans uncommitted ones", async () => {
    // A running job on M3 holds it for the hours it still needs (3 h estimate − 1 h booked).
    const running = await jobcard({ ops: [{ seq: 10, name: "Running", hours: 3, machine: "M3", status: "IN_PROGRESS" }] });
    await db.prisma.jobcardOperation.update({ where: { id: running.ops[0].id }, data: { actualHours: 1 } });
    const next = await jobcard({ ops: [{ seq: 10, name: "After running", hours: 1, machine: "M3" }] });
    const pn = await preview([next.id]);
    assert.equal(proposal(pn, next.ops[0].id).plannedStart, isoAt(MON, "11:00"));
    assert.ok(pn.bookings.some((b) => b.kind === "RUNNING" && b.operationId === running.ops[0].id && b.end === isoAt(MON, "11:00")));

    // Committed JC-T-0003 gets a new operation without dates: the default preview fills only that one.
    const j3 = await db.prisma.jobcard.findFirstOrThrow({ where: { number: "JC-T-0003" }, include: { operations: true } });
    const added = await db.prisma.jobcardOperation.create({ data: { jobcardId: j3.id, sequence: 20, processName: "Wash", estimatedHours: 2, machineId: m.M1, workCenterId: wc.A } });
    const p = await preview(undefined);
    const fill = p.jobcards.find((j) => j.id === j3.id);
    assert.equal(fill?.mode, "FILL");
    assert.equal(p.proposals.some((x) => x.operationId === j3.operations[0].id), false, "committed operations keep their slot");
    // M1: JC-T-0001 holds Monday 09–13 and JC-T-0003 Tuesday 09–11 (committed). Medium priority goes first:
    // JC-T-0002 (committed, its operation cleared above) is filled Monday 13–17, JC-T-0004 takes Tuesday 11–12.
    const j2 = await db.prisma.jobcard.findFirstOrThrow({ where: { number: "JC-T-0002" }, include: { operations: true } });
    const j3b = await db.prisma.jobcard.findFirstOrThrow({ where: { number: "JC-T-0004" }, include: { operations: true } });
    assert.equal(p.jobcards.find((j) => j.id === j2.id)?.mode, "FILL");
    assert.equal(proposal(p, j2.operations[0].id).plannedStart, isoAt(MON, "13:00"));
    assert.equal(proposal(p, j3b.operations[0].id).plannedStart, isoAt(TUE, "11:00"));
    const wash = proposal(p, added.id);
    assert.equal(wash.plannedStart, isoAt(TUE, "12:00"), "after its committed predecessor and the higher-priority work");
    assert.equal(wash.plannedEnd, isoAt(TUE, "14:00"));
    const onM1 = p.proposals.filter((x) => x.resourceKey === `M:${m.M1}`).map((x) => [Date.parse(x.plannedStart), Date.parse(x.plannedEnd)] as const)
      .concat(p.bookings.filter((b) => b.kind !== "PROPOSED" && b.resourceKeys.includes(`M:${m.M1}`)).map((b) => [Date.parse(b.start), Date.parse(b.end)] as const))
      .sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < onM1.length; i++) assert.ok(onM1[i][0] >= onM1[i - 1][1], "no two bookings overlap on M1");
    assert.ok(p.jobcards.some((j) => j.number === "JC-T-0005" && j.mode === "REPLAN"), "uncommitted jobcards are planned in full");
    assert.equal(p.jobcards.some((j) => j.number === "JC-T-0001"), false, "fully committed jobcards are left alone");
  });

  it("routing guard: 409 on a committed schedule, force with a reason by a manager releases it", async () => {
    const j1 = await db.prisma.jobcard.findFirstOrThrow({ where: { number: "JC-T-0001" } });
    const segs = ["jobcards", String(j1.id), "plan-operations"];
    rejected(await call(guard.post!(fakeReq(), segs, {}, u.admin)), 409,
      /^Jobcard JC-T-0001 has a committed finite schedule \(07-01-2030\); re-plan it in the planner, or send force with a reason$/);
    rejected(await call(guard.post!(fakeReq(), ["jobcards", String(j1.id), "apply-routing"], {}, u.admin)), 409, /committed finite schedule/);
    rejected(await call(guard.post!(fakeReq(), ["jobcards", String(j1.id), "apply-routing"], { schedule: "true", mode: "append" }, u.admin)), 409);
    assert.equal(await guard.post!(fakeReq(), ["jobcards", String(j1.id), "apply-routing"], { schedule: false }, u.admin), null, "apply without dates is let through");
    assert.equal(await guard.post!(fakeReq(), ["jobcards", String(j1.id), "activity"], {}, u.admin), null, "other jobcard routes are ignored");
    rejected(await call(guard.post!(fakeReq(), segs, { force: true }, u.mgr)), 422, /reason/);
    // The owning Project Engineer may plan the jobcard but not override a committed schedule.
    await db.prisma.jobcard.update({ where: { id: j1.id }, data: { projectEngineerId: u.pe.id } });
    rejected(await call(guard.post!(fakeReq(), segs, { force: true, reason: "Re-plan the route" }, u.pe)), 403, /Admin or Manager/);
    // A Project Engineer who may not change the jobcard gets round 2's own 403, not the guard's.
    assert.equal(await guard.post!(fakeReq(), segs, {}, u.pe2), null);
    assert.equal(guard.permission!("POST", segs), undefined);

    // Forced by a manager: the commitment is released and round-2 routing re-plans the jobcard.
    const { API_EXTENSIONS } = await import("../src/server/api/ext/index");
    const routeLike = async (body: Record<string, unknown>, user: SessionUser) => {
      for (const e of API_EXTENSIONS) {
        const res = await e.post?.(fakeReq(), segs, body, user);
        if (res) return res;
      }
      return null;
    };
    const forced = ok(await call(routeLike({ force: true, reason: "Rework order — routing re-plan" }, u.mgr)));
    assert.equal(forced.jobcardId, j1.id, "round-2 plan-operations ran");
    assert.equal((await db.prisma.jobcard.findUniqueOrThrow({ where: { id: j1.id } })).scheduleCommittedAt, null);
    const release = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "RELEASE_SCHEDULE", entityId: j1.id } });
    assert.match(String(release.details), /Rework order/);
    assert.ok(await db.prisma.jobcardNote.findFirst({ where: { jobcardId: j1.id, kind: "SCHEDULE", body: { contains: "released" } } }));
    // Not committed any more: the guard lets round 2 through without force.
    assert.equal(await guard.post!(fakeReq(), segs, {}, u.admin), null);
  });

  it("permissions: route rules, row scope and hidden work of other jobcards", async () => {
    const { authorizeRoute } = await import("../src/server/api/rbac");
    const READ = { kind: "module", module: "production-planning", action: "read" };
    const WRITE = { kind: "module", module: "production-planning", action: "write" };
    const perm = ext.permission!;
    assert.deepEqual(perm("POST", ["planner", "preview"]), READ);
    assert.deepEqual(perm("POST", ["planner", "commit"]), WRITE);
    assert.deepEqual(perm("GET", ["planner", "load"]), READ);
    assert.deepEqual(perm("PUT", ["jobcard-operations", "5", "plan"]), WRITE);
    assert.equal(perm("GET", ["planner", "preview"]), undefined);
    assert.equal(perm("POST", ["jobcard-operations", "5", "plan"]), undefined);
    assert.equal(perm("PUT", ["jobcard-operations", "x", "plan"]), undefined);
    assert.equal(perm("POST", ["jobcards", "1", "plan-operations"]), undefined, "routing keeps its own routes");
    const status = (method: "GET" | "POST" | "PUT", path: string, user: SessionUser) => authorizeRoute(method, path.split("/").filter(Boolean), user)?.status ?? null;
    assert.equal(status("POST", "/planner/preview", u.staff), null);
    assert.equal(status("POST", "/planner/commit", u.staff), 403);
    assert.equal(status("POST", "/planner/commit", u.pe), null);
    assert.equal(status("PUT", "/jobcard-operations/1/plan", u.dh), 403);
    assert.equal(status("GET", "/planner/load", u.dh), null);
    assert.equal(status("GET", "/planner/load", u.op), 403);
    assert.equal(status("POST", "/planner/preview", u.op), 403);

    // The ext handlers answer only their own routes.
    const loadRes = ok(await call(ext.get!(fakeReq(`http://localhost/api/planner/load?from=${MON}&to=${TUE}`), ["planner", "load"], u.admin)));
    assert.equal(loadRes.days.length, 2);
    rejected(await call(ext.get!(fakeReq(`http://localhost/api/planner/load?from=07-01-2030`), ["planner", "load"], u.admin)), 400, /From must be a date/);
    assert.equal(await ext.get!(fakeReq(), ["capacity"], u.admin), null);
    rejected(await call(ext.post!(fakeReq(), ["planner", "preview"], { horizonDays: 500 }, u.admin)), 400, /Horizon days must be a whole number from 1 to 120/);
    rejected(await call(ext.post!(fakeReq(), ["planner", "commit"], { proposals: [] }, u.admin)), 400, /Proposals must list at least one operation/);
    rejected(await call(ext.put!(fakeReq(), ["jobcard-operations", "999999", "plan"], { plannedStart: `${MON}T09:00` }, u.admin)), 404);

    // Row scope: a Project Engineer plans only own jobcards and sees other work as hidden.
    const mine = await jobcard({ pe: u.pe2.id, ops: [{ seq: 10, name: "PE job", hours: 1, machine: "M2" }] });
    const pv = await preview(undefined, u.pe2);
    assert.deepEqual(pv.jobcards.map((j) => j.id), [mine.id], "only the engineer's own jobcard is a candidate");
    assert.ok(pv.bookings.some((b) => b.hidden && b.jobcardNumber === null && b.label.startsWith("Other work")), "other work is anonymised");
    await rejects(preview([(await db.prisma.jobcard.findFirstOrThrow({ where: { number: "JC-T-0002" } })).id], u.pe2), 403, /not accessible/);
    ok(await commit(pv, u.pe2));
    const other = await jobcard({ ops: [{ seq: 10, name: "Not mine", hours: 1, machine: "M2" }] });
    const po = await preview([other.id]);
    rejected(await commit(po, u.pe2), 403);
    const dhLoad = await planner.plannerLoad(u.dh, { from: MON, to: MON }, db.prisma, NOW);
    assert.ok(dhLoad.bookings.length > 0 && dhLoad.bookings.every((b) => b.hidden), "a department head without assignments sees only hidden work");
  });

  it("planner page data: candidates, committed operations in range, machines and row scope", async () => {
    const board = await planner.plannerBoard(u.admin, { from: MON, days: 7 }, db.prisma, NOW);
    assert.equal(board.load.days.length, 7);
    assert.equal(board.load.days[2].holiday, "Plant holiday");
    const j3 = board.candidates.find((c) => c.number === "JC-T-0003");
    assert.ok(j3?.committedAt, "committed jobcards with work left are candidates");
    assert.equal(j3!.openOperations, 2);
    assert.equal(j3!.unplannedOperations, 1);
    const chamfer = board.committed.find((o) => o.jobcardNumber === "JC-T-0003" && o.sequence === 10);
    assert.equal(chamfer?.plannedStart, isoAt(TUE, "09:00"));
    assert.equal(chamfer?.machineCode, "M1");
    assert.equal(chamfer?.workCenterCode, "WC-A");
    assert.equal(chamfer?.hours, 2);
    assert.equal(board.committed.some((o) => o.jobcardNumber === "JC-T-0001"), false, "a released schedule is not listed");
    assert.equal(board.machines.some((x) => x.code === "M5"), false, "retired machines are not offered");
    assert.equal(board.activeWorkCenters, 3);
    const later = await planner.plannerBoard(u.admin, { from: "2030-02-01", days: 7 }, db.prisma, NOW);
    assert.equal(later.committed.length, 0, "only operations inside the range");

    const own = new Set((await db.prisma.jobcard.findMany({ where: { projectEngineerId: u.pe2.id }, select: { number: true } })).map((j) => j.number));
    const scoped = await planner.plannerBoard(u.pe2, { from: MON, days: 7 }, db.prisma, NOW);
    assert.ok(scoped.committed.length > 0 && scoped.committed.every((o) => own.has(o.jobcardNumber)), "row scope applies to committed operations");
    assert.ok(scoped.candidates.length > 0 && scoped.candidates.every((c) => own.has(c.number)), "row scope applies to candidates");
  });

  /* ── review fixes ── */

  it("fill mode keeps the sequence around committed slots; commit checks both directions", async () => {
    const X1 = await freshMachine("X1"), X2 = await freshMachine("X2");
    const j = await rawJobcard([{ seq: 10, name: "Cut", hours: 2, machineId: X1 }, { seq: 20, name: "Weld", hours: 1, machineId: X2 }]);
    ok(await commit(await preview([j.id])));
    const weld = await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: j.ops[1].id } });
    assert.equal(weld.plannedStart?.toISOString(), isoAt(MON, "11:00"));
    // Take Cut out of the schedule and let another job fill X1 for the whole Monday.
    ok(await planOp(j.ops[0].id, { clear: true }));
    const k = await rawJobcard([{ seq: 10, name: "Long cut", hours: 8, machineId: X1 }]);
    ok(await commit(await preview([k.id])));

    // Default preview fills Cut, but it cannot finish before Weld's committed Monday 11:00 slot.
    const p = await preview(undefined);
    assert.equal(p.jobcards.find((x) => x.id === j.id)?.mode, "FILL");
    assert.equal(p.proposals.some((x) => x.operationId === j.ops[0].id), false, "no proposal that breaks the sequence");
    const issue = p.issues.find((i) => i.operationId === j.ops[0].id);
    assert.equal(issue?.status, 409);
    assert.match(issue!.reason, new RegExp(`cannot finish before ${j.number}/20 Weld starts \\(07-01-2030 11:00\\), which keeps its committed slot`));
    // A crafted commit of that slot is refused, and nothing is written.
    rejected(await call(planner.commitSchedule({ from: p.from, proposals: [{ operationId: j.ops[0].id, plannedStart: isoAt(TUE, "09:00"), plannedEnd: isoAt(TUE, "11:00") }] }, u.admin, db.prisma, NOW)),
      422, new RegExp(`${j.number}/10 Cut would finish at 08-01-2030 11:00, after ${j.number}/20 Weld starts \\(07-01-2030 11:00\\)`));
    assert.equal((await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: j.ops[0].id } })).plannedStart, null);

    // Once Weld moves to Tuesday afternoon, Cut fits in front of it.
    ok(await planOp(j.ops[1].id, { plannedStart: `${TUE}T13:00` }));
    const p2 = await preview(undefined);
    const cut = proposal(p2, j.ops[0].id);
    assert.equal(cut.plannedStart, isoAt(TUE, "09:00"));
    assert.equal(cut.plannedEnd, isoAt(TUE, "11:00"));
    ok(await commit(p2, u.admin, [j.ops[0].id]));
  });

  it("re-planning a committed jobcard that cannot be placed releases its old slots instead of blocking the commit", async () => {
    const Y1 = await freshMachine("Y1");
    const a = await rawJobcard([{ seq: 10, name: "Bore A", hours: 2, machineId: Y1 }], "URGENT");
    ok(await commit(await preview([a.id])));
    await db.prisma.jobcardOperation.update({ where: { id: a.ops[0].id }, data: { estimatedHours: 10 } });
    const b = await rawJobcard([{ seq: 10, name: "Bore B", hours: 1, machineId: Y1 }]);
    // One-day horizon: A (10 h, urgent, tried first) has no slot; B takes Monday 09:00, inside A's old slot.
    const p = await planner.scheduleJobcards({ jobcardIds: [a.id, b.id], from: MON, horizonDays: 1 }, { user: u.admin, now: NOW });
    assert.equal(p.issues.find((i) => i.operationId === a.ops[0].id)?.status, 409);
    assert.equal(proposal(p, b.ops[0].id).plannedStart, isoAt(MON, "09:00"));
    assert.ok(p.warnings.some((w) => w.startsWith(`${a.number}: nothing could be placed — committing this preview releases its committed schedule`)), JSON.stringify(p.warnings));

    const res = ok(await call(planner.commitSchedule({
      from: p.from,
      proposals: p.proposals.map((x) => ({ operationId: x.operationId, plannedStart: x.plannedStart, plannedEnd: x.plannedEnd, resourceKey: x.resourceKey })),
      replan: p.jobcards.filter((x) => x.mode === "REPLAN").map((x) => x.id),
    }, u.admin, db.prisma, NOW)));
    assert.equal(res.committed, 1);
    assert.deepEqual(res.released, [{ id: a.id, number: a.number, unplanned: 1 }]);
    const boreA = await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: a.ops[0].id } });
    assert.equal(boreA.plannedStart, null);
    assert.equal(boreA.plannedEnd, null);
    assert.equal((await db.prisma.jobcard.findUniqueOrThrow({ where: { id: a.id } })).scheduleCommittedAt, null, "the commitment is released");
    const trail = await db.prisma.auditLog.findFirstOrThrow({ where: { action: "RELEASE_SCHEDULE", entity: "Jobcard", entityId: a.id } });
    assert.match(String(trail.details), /"route":"planner-commit"/);
    assert.match(String(trail.details), /"before":\{"start":"2030-01-07T03:30:00.000Z"/);
    assert.ok(await db.prisma.jobcardNote.findFirst({ where: { jobcardId: a.id, kind: "SCHEDULE", body: { contains: "no operation could be placed" } } }));
    assert.equal((await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: b.ops[0].id } })).plannedStart?.toISOString(), isoAt(MON, "09:00"));

    // Committed again by someone else after the preview: that newer schedule is kept, so the overlap is refused.
    const Y3 = await freshMachine("Y3");
    const a2 = await rawJobcard([{ seq: 10, name: "Bore C", hours: 2, machineId: Y3 }], "URGENT");
    ok(await commit(await preview([a2.id])));
    await db.prisma.jobcardOperation.update({ where: { id: a2.ops[0].id }, data: { estimatedHours: 10 } });
    const b2 = await rawJobcard([{ seq: 10, name: "Bore D", hours: 1, machineId: Y3 }]);
    const p2 = await planner.scheduleJobcards({ jobcardIds: [a2.id, b2.id], from: MON, horizonDays: 1 }, { user: u.admin, now: NOW });
    await db.prisma.jobcard.update({ where: { id: a2.id }, data: { scheduleCommittedAt: new Date(NOW + 60_000) } });
    rejected(await call(planner.commitSchedule({
      from: p2.from, previewedAt: p2.generatedAt, replan: [a2.id, b2.id],
      proposals: p2.proposals.map((x) => ({ operationId: x.operationId, plannedStart: x.plannedStart, plannedEnd: x.plannedEnd, resourceKey: x.resourceKey })),
    }, u.admin, db.prisma, NOW + 120_000)), 409, new RegExp(`overlaps ${a2.number}/10 Bore C`));
    assert.equal((await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: a2.ops[0].id } })).plannedStart?.toISOString(), isoAt(MON, "09:00"), "the newer schedule stays");

    // A re-plan list never touches jobcards the user may not change.
    const y2 = await freshMachine("Y2");
    const own = await rawJobcard([{ seq: 10, name: "Own", hours: 1, machineId: y2 }]);
    await db.prisma.jobcard.update({ where: { id: own.id }, data: { projectEngineerId: u.pe.id } });
    const foreign = await rawJobcard([{ seq: 10, name: "Foreign", hours: 1, machineId: y2 }]);
    ok(await commit(await preview([foreign.id])));
    const po = await preview([own.id], u.pe);
    rejected(await call(planner.commitSchedule({
      from: po.from, proposals: po.proposals.map((x) => ({ operationId: x.operationId, plannedStart: x.plannedStart, plannedEnd: x.plannedEnd })), replan: [own.id, foreign.id],
    }, u.pe, db.prisma, NOW)), 403);
    assert.ok((await db.prisma.jobcard.findUniqueOrThrow({ where: { id: foreign.id } })).scheduleCommittedAt, "the foreign commitment stays");
  });

  it("overdue committed operations are planned again; committed slots on a stopped machine are flagged", async () => {
    const Z1 = await freshMachine("Z1"), Z2 = await freshMachine("Z2");
    const j = await rawJobcard([{ seq: 10, name: "Mill", hours: 2, machineId: Z1 }, { seq: 20, name: "Drill", hours: 1, machineId: Z2 }]);
    ok(await commit(await preview([j.id])));
    // Tuesday 06:00: Monday's slots passed and nothing started.
    const later = T(TUE, "06:00");
    const p = await planner.scheduleJobcards({ horizonDays: 21 }, { user: u.admin, now: later });
    assert.equal(p.jobcards.find((x) => x.id === j.id)?.mode, "FILL");
    const mill = proposal(p, j.ops[0].id), drill = proposal(p, j.ops[1].id);
    assert.equal(mill.plannedStart, isoAt(TUE, "09:00"));
    assert.equal(drill.plannedStart, isoAt(TUE, "11:00"), "the next step still waits for the re-planned one");
    assert.ok(p.warnings.some((w) => /committed operation\(s\) passed their planned slot without starting/.test(w)), JSON.stringify(p.warnings));
    // Committing only Mill: Drill's passed Monday slot holds nothing, so it does not block the sequence check.
    ok(await call(planner.commitSchedule({ from: p.from, proposals: [{ operationId: mill.operationId, plannedStart: mill.plannedStart, plannedEnd: mill.plannedEnd, resourceKey: mill.resourceKey }] }, u.admin, db.prisma, later)));
    assert.equal((await db.prisma.jobcardOperation.findUniqueOrThrow({ where: { id: j.ops[0].id } })).plannedStart?.toISOString(), isoAt(TUE, "09:00"));
    // The load view counts Drill (slot passed, not started) as overdue, not as booked work.
    const loadTue = await planner.plannerLoad(u.admin, { from: MON, to: TUE }, db.prisma, later);
    assert.ok(loadTue.overdue.operations >= 1 && loadTue.overdue.jobcards >= 1, JSON.stringify(loadTue.overdue));
    const before = await planner.plannerLoad(u.admin, { from: MON, to: TUE }, db.prisma, NOW);
    assert.equal(before.overdue.operations, 0, "nothing is overdue before the slots pass");

    // A breakdown on Z1 after the commit: the slot stays, and the preview says so.
    await db.prisma.machineDowntime.create({ data: { machineId: Z1, startAt: new Date(T(TUE, "07:00")), endAt: null, category: "BREAKDOWN", reason: "Coolant pump" } });
    const pz = await planner.scheduleJobcards({ horizonDays: 21 }, { user: u.admin, now: later });
    assert.ok(pz.warnings.some((w) => w.includes("sit on a machine or work centre that is down or unavailable") && w.includes(`${j.number}/10 Mill on Z1`)), JSON.stringify(pz.warnings));
  });

  it("routing guard: a forced override keeps the commitment when round 2 is going to refuse", async () => {
    const V1 = await freshMachine("V1");
    const j = await rawJobcard([{ seq: 10, name: "Face", hours: 1, machineId: V1 }]);
    ok(await commit(await preview([j.id])));
    // No routing for this jobcard (no item): round-2 apply-routing refuses, so nothing is released.
    assert.equal(await guard.post!(fakeReq(), ["jobcards", String(j.id), "apply-routing"], { force: true, reason: "Apply the new route" }, u.mgr), null);
    assert.ok((await db.prisma.jobcard.findUniqueOrThrow({ where: { id: j.id } })).scheduleCommittedAt, "still committed");
    assert.equal(await db.prisma.auditLog.count({ where: { action: "RELEASE_SCHEDULE", entityId: j.id } }), 0);
    // Nothing open to plan: round-2 plan-operations refuses (422), the commitment stays as well.
    await db.prisma.jobcardOperation.update({ where: { id: j.ops[0].id }, data: { status: "COMPLETED", completedAt: new Date(NOW) } });
    assert.equal(await guard.post!(fakeReq(), ["jobcards", String(j.id), "plan-operations"], { force: true, reason: "Re-plan" }, u.mgr), null);
    assert.ok((await db.prisma.jobcard.findUniqueOrThrow({ where: { id: j.id } })).scheduleCommittedAt);
    // Without force the guard still answers 409.
    rejected(await call(guard.post!(fakeReq(), ["jobcards", String(j.id), "plan-operations"], {}, u.mgr)), 409, /committed finite schedule/);
  });
});
