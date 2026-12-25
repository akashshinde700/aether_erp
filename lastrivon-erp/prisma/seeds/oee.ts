import type { Prisma } from "@prisma/client";
import { todayISO } from "../../src/lib/format";
import {
  COMMON_REASONS, addDays, dayToDate, isWorkingDay, minutesBetween, plannedProduction, shiftWindow, type DowntimeCategoryKey,
  type StopInput,
} from "../../src/lib/oee";
import type { SeedCtx } from "./types";

/*
 * Shop-floor demo data (fictional):
 *  - shifts A 06:00–14:00 and B 14:00–22:00 (Mon–Sat, plant-wide) and C 22:00–06:00 (Mon–Fri; the
 *    CNC work centre when the routing seed put MC-01 and MC-02 in one, else plant-wide)
 *  - fixed-date holidays for 2026 and 2027 plus a company Diwali shutdown
 *  - 30 days of stoppages and one production log per machine per finished shift, generated with a
 *    fixed pseudo-random sequence so every run gives the same picture; planned / run minutes follow
 *    the recorded stoppages exactly (lib/oee plannedProduction), like the API defaults
 *  - one breakdown still open on the surface grinder, so the board shows a machine down
 */

type Profile = { ideal: number; perf: [number, number]; reject: number; stopP: number; breakdownReason: string };

const PROFILES: Record<string, Profile> = {
  "MC-01": { ideal: 240, perf: [0.78, 0.9], reject: 0.015, stopP: 0.55, breakdownReason: "Spindle overheating" },
  "MC-02": { ideal: 180, perf: [0.84, 0.94], reject: 0.01, stopP: 0.35, breakdownReason: "Hydraulic oil leak" },
  "MC-03": { ideal: 90, perf: [0.74, 0.86], reject: 0.025, stopP: 0.5, breakdownReason: "Coolant pump failure" },
  "MC-04": { ideal: 60, perf: [0.7, 0.84], reject: 0.01, stopP: 0.3, breakdownReason: "Belt or bearing failure" },
  "FB-01": { ideal: 600, perf: [0.76, 0.88], reject: 0.03, stopP: 0.45, breakdownReason: "Electrical fault" },
  "FB-02": { ideal: 45, perf: [0.82, 0.93], reject: 0.008, stopP: 0.5, breakdownReason: "Hydraulic oil leak" },
};
const DEFAULT_PROFILE: Profile = { ideal: 120, perf: [0.76, 0.88], reject: 0.015, stopP: 0.4, breakdownReason: "Electrical fault" };

/** Weighted causes of unplanned stops. */
const CAUSES: [DowntimeCategoryKey, number][] = [
  ["BREAKDOWN", 30], ["SETUP_CHANGEOVER", 28], ["NO_MATERIAL", 16], ["QUALITY_ISSUE", 10], ["NO_OPERATOR", 8], ["POWER_FAILURE", 8],
];

const ACTIONS: Record<string, string[]> = {
  "Spindle overheating": ["Cleaned the spindle cooling fins and topped up the chiller", "Replaced the spindle cooling fan"],
  "Hydraulic oil leak": ["Replaced the leaking hose and topped up the hydraulic oil", "Tightened the fitting and replaced the O-ring"],
  "Coolant pump failure": ["Replaced the coolant pump seal", "Cleared the blocked coolant line and restarted the pump"],
  "Belt or bearing failure": ["Replaced the drive belt and re-tensioned", "Replaced the worn bearing"],
  "Electrical fault": ["Replaced the blown fuse in the control panel", "Re-terminated the loose earth cable"],
  "Tool breakage": ["Replaced the end mill and re-set the tool offset"],
  "Servo / drive alarm": ["Reset the drive and cleared the axis alarm after checking the cable"],
};

/** `now` is the seed's clock (the moment it runs); a test passes a fixed one to pin the time of day. */
export async function seedOee(ctx: SeedCtx, now: number = Date.now()): Promise<void> {
  const { prisma } = ctx;
  if (await prisma.shift.count()) return; // already seeded

  let seed = 20261224 >>> 0;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rand() * list.length) % list.length];
  const between = (a: number, b: number) => a + (b - a) * rand();
  const weighted = (list: [DowntimeCategoryKey, number][]) => {
    let r = rand() * list.reduce((s, [, w]) => s + w, 0);
    for (const [k, w] of list) {
      r -= w;
      if (r <= 0) return k;
    }
    return list[0][0];
  };
  const email = (local: string) => `${local}@shreeforge.example.com`;
  const uid = (local: string): number | null => ctx.users[email(local)] ?? null;

  const machines = await prisma.machine.findMany({
    where: { status: "ACTIVE" },
    orderBy: { code: "asc" },
    select: { id: true, code: true, workCenterId: true, departmentId: true, department: { select: { code: true, headUserId: true } } },
  });
  if (!machines.length) return;

  /* ── shifts ── */
  const byCode = new Map(machines.map((m) => [m.code, m]));
  const cncCentre = byCode.get("MC-01")?.workCenterId && byCode.get("MC-01")?.workCenterId === byCode.get("MC-02")?.workCenterId
    ? byCode.get("MC-01")!.workCenterId
    : null;
  // Set up before the 31 days of history below: log coverage counts a shift only from when it existed.
  const createdAt = ctx.daysAgo(90);
  const shiftA = await prisma.shift.create({ data: { code: "A", name: "First (general)", startTime: "06:00", endTime: "14:00", breakMinutes: 30, daysMask: "1111110", createdAt } });
  const shiftB = await prisma.shift.create({ data: { code: "B", name: "Second", startTime: "14:00", endTime: "22:00", breakMinutes: 30, daysMask: "1111110", createdAt } });
  const shiftC = await prisma.shift.create({ data: { code: "C", name: "Night", startTime: "22:00", endTime: "06:00", breakMinutes: 30, daysMask: "1111100", workCenterId: cncCentre, createdAt } });
  await prisma.shift.create({ data: { code: "GEN-SUN", name: "Sunday maintenance (inactive)", startTime: "09:00", endTime: "13:00", breakMinutes: 0, daysMask: "0000001", isActive: false, createdAt } });
  const shifts = [shiftA, shiftB, shiftC];

  /* ── holidays ── */
  const holidays: [string, string][] = [
    ["2026-01-26", "Republic Day"], ["2026-05-01", "Maharashtra Day"], ["2026-08-15", "Independence Day"], ["2026-10-02", "Gandhi Jayanti"],
    ["2026-11-09", "Diwali shutdown (company)"], ["2026-11-10", "Diwali shutdown (company)"], ["2026-12-25", "Christmas"],
    ["2027-01-26", "Republic Day"], ["2027-05-01", "Maharashtra Day"], ["2027-08-15", "Independence Day"], ["2027-10-02", "Gandhi Jayanti"],
    ["2027-12-25", "Christmas"],
  ];
  await prisma.holiday.createMany({ data: holidays.map(([d, name]) => ({ date: dayToDate(d), name })) });
  const holidaySet = new Set(holidays.map(([d]) => d));

  /* ── people ── */
  const opsByDept: Record<string, number[]> = {
    MCH: [uid("op.ganesh"), uid("op.kiran")].filter((x): x is number => x !== null),
    FAB: [uid("op.mahesh")].filter((x): x is number => x !== null),
  };
  const fallbackHead = uid("manager") ?? uid("admin");
  const headOf = (m: (typeof machines)[number]) => m.department?.headUserId ?? fallbackHead;
  const operatorFor = (m: (typeof machines)[number], dayIdx: number, shiftIdx: number) => {
    const list = opsByDept[m.department?.code ?? ""] ?? [];
    return list.length ? list[(dayIdx + shiftIdx) % list.length] : null;
  };

  const jobcards = await prisma.jobcard.findMany({
    where: { number: { in: [`JC-${ctx.YY}-00007`, `JC-${ctx.YY}-00008`] } },
    select: { id: true, number: true, assignedOperatorId: true, operations: { orderBy: { sequence: "asc" }, select: { id: true, departmentId: true } } },
  });
  const jobFor = (m: (typeof machines)[number]) => {
    const jc = m.code === "MC-01" ? jobcards.find((j) => j.number.endsWith("00007")) : m.code === "FB-01" ? jobcards.find((j) => j.number.endsWith("00008")) : undefined;
    if (!jc) return { jobcardId: null, operationId: null };
    const op = jc.operations.find((o) => o.departmentId === m.departmentId) ?? null;
    return { jobcardId: jc.id, operationId: op?.id ?? null };
  };

  /* ── stoppages ── */
  const today = todayISO(new Date(now));
  const days = Array.from({ length: 31 }, (_, i) => addDays(today, i - 30));
  type Stop = Prisma.MachineDowntimeCreateManyInput & { startAt: Date; endAt: Date | null };
  const stops: Stop[] = [];
  const stopsOf = new Map<number, StopInput[]>(); // machine id → stops (its own and its work centre's)
  const addStop = (s: Stop, affects: number[]) => {
    stops.push(s);
    for (const id of affects) {
      const list = stopsOf.get(id) ?? [];
      list.push({ start: s.startAt.getTime(), end: s.endAt?.getTime() ?? null, isPlanned: Boolean(s.isPlanned) });
      stopsOf.set(id, list);
    }
  };
  const overlaps = (machineId: number, a: number, b: number) =>
    (stopsOf.get(machineId) ?? []).some((s) => a < (s.end ?? now) && s.start < b);

  // The breakdown that is still open: the surface grinder stopped about two hours ago.
  const grinder = byCode.get("MC-03") ?? machines[0];
  const openStart = new Date(Math.floor((now - 125 * 60_000) / 60_000) * 60_000);
  addStop({
    machineId: grinder.id, workCenterId: grinder.workCenterId, startAt: openStart, endAt: null, minutes: null, category: "BREAKDOWN", isPlanned: false,
    reason: (PROFILES[grinder.code] ?? DEFAULT_PROFILE).breakdownReason, reportedById: opsByDept.MCH[1] ?? opsByDept.MCH[0] ?? headOf(grinder),
    createdAt: new Date(openStart.getTime() + 4 * 60_000), updatedAt: new Date(openStart.getTime() + 4 * 60_000),
  }, [grinder.id]);

  // A power cut on the whole CNC work centre, when there is one.
  const cutDay = [...days].reverse().find((d, i) => i >= 4 && !holidaySet.has(d) && isWorkingDay(shiftA.daysMask, d));
  if (cncCentre && cutDay) {
    const day = cutDay;
    const start = new Date(shiftWindow(day, shiftA).start + 300 * 60_000);
    const end = new Date(start.getTime() + 40 * 60_000);
    if (end.getTime() < now) {
      const inCentre = machines.filter((m) => m.workCenterId === cncCentre);
      addStop({
        machineId: null, workCenterId: cncCentre, startAt: start, endAt: end, minutes: 40, category: "POWER_FAILURE", isPlanned: false,
        reason: "Grid power cut", actionTaken: "Restarted the machines after the supply came back; re-referenced the axes",
        reportedById: headOf(inCentre[0] ?? machines[0]), closedById: headOf(inCentre[0] ?? machines[0]), createdAt: start, updatedAt: end,
      }, inCentre.map((m) => m.id));
    }
  }

  days.forEach((day, dayIdx) => {
    if (holidaySet.has(day)) return;
    shifts.forEach((shift, shiftIdx) => {
      if (!isWorkingDay(shift.daysMask, day)) return;
      const w = shiftWindow(day, shift);
      if (w.end > now) return; // only finished shifts
      for (const m of machines) {
        if (shift.workCenterId && shift.workCenterId !== m.workCenterId) continue;
        const profile = PROFILES[m.code] ?? DEFAULT_PROFILE;
        const operator = operatorFor(m, dayIdx, shiftIdx);
        const head = headOf(m);
        // Preventive maintenance: every other Saturday, first hour of shift A, machines taking turns.
        if (shiftIdx === 0 && isWorkingDay("0000010", day) && (dayIdx + m.id) % 2 === 0) {
          const start = new Date(w.start + 60 * 60_000);
          const end = new Date(start.getTime() + 60 * 60_000);
          addStop({
            machineId: m.id, workCenterId: m.workCenterId, startAt: start, endAt: end, minutes: 60, category: "PLANNED_MAINTENANCE", isPlanned: true,
            reason: pick(COMMON_REASONS.PLANNED_MAINTENANCE), actionTaken: "Checklist completed; oil levels and guards checked",
            reportedById: head, closedById: head, createdAt: start, updatedAt: end,
          }, [m.id]);
          continue;
        }
        // Up to two unplanned stops in a shift.
        for (let k = 0; k < 2; k++) {
          if (rand() >= (k === 0 ? profile.stopP : 0.25)) break;
          const category = weighted(CAUSES);
          const duration = Math.round((category === "BREAKDOWN" ? between(40, 220) : between(15, 90)) / 5) * 5;
          const span = (w.end - w.start) / 60_000;
          const offset = Math.round(between(30, Math.max(31, span - duration - 15)) / 5) * 5;
          const start = new Date(w.start + offset * 60_000);
          const end = new Date(start.getTime() + duration * 60_000);
          if (end.getTime() > now || overlaps(m.id, start.getTime(), end.getTime())) continue;
          const reason = category === "BREAKDOWN"
            ? (rand() < 0.6 ? profile.breakdownReason : pick(COMMON_REASONS.BREAKDOWN))
            : pick(COMMON_REASONS[category]);
          const action = category === "BREAKDOWN"
            ? pick(ACTIONS[reason] ?? ["Fault found and repaired by maintenance; trial run OK"])
            : category === "SETUP_CHANGEOVER" ? "First piece approved" : category === "NO_MATERIAL" ? "Material issued from stores" : null;
          addStop({
            machineId: m.id, workCenterId: m.workCenterId, startAt: start, endAt: end, minutes: minutesBetween(start, end), category, isPlanned: false,
            reason, actionTaken: action, reportedById: operator ?? head, closedById: category === "BREAKDOWN" ? head : operator ?? head,
            createdAt: new Date(start.getTime() + 3 * 60_000), updatedAt: end,
          }, [m.id]);
        }
      }
    });
  });
  await prisma.machineDowntime.createMany({ data: stops });

  /* ── production logs: one per machine per finished shift ── */
  const logs: Prisma.MachineLogCreateManyInput[] = [];
  days.forEach((day, dayIdx) => {
    if (holidaySet.has(day)) return;
    shifts.forEach((shift, shiftIdx) => {
      if (!isWorkingDay(shift.daysMask, day)) return;
      if (shiftWindow(day, shift).end > now) return;
      for (const m of machines) {
        if (shift.workCenterId && shift.workCenterId !== m.workCenterId) continue;
        const profile = PROFILES[m.code] ?? DEFAULT_PROFILE;
        const pp = plannedProduction(shift, day, stopsOf.get(m.id) ?? [], now);
        if (pp.plannedMinutes <= 0) continue;
        const perf = between(profile.perf[0], profile.perf[1]) * (shiftIdx === 2 ? 0.96 : 1); // nights run a little slower
        const total = pp.runMinutes > 0 ? Math.floor((pp.runMinutes * 60 * perf) / profile.ideal) : 0;
        const reject = total > 0 ? Math.min(total, Math.round(total * profile.reject * between(0.3, 1.8))) : 0;
        const operator = operatorFor(m, dayIdx, shiftIdx);
        const job = dayIdx >= 18 ? jobFor(m) : { jobcardId: null, operationId: null };
        logs.push({
          date: dayToDate(day), shiftId: shift.id, machineId: m.id, workCenterId: m.workCenterId,
          jobcardId: job.jobcardId, operationId: job.operationId, operatorId: operator,
          plannedMinutes: pp.plannedMinutes, runMinutes: pp.runMinutes, idealCycleSeconds: profile.ideal,
          totalQty: total, goodQty: total - reject, rejectQty: reject,
          remarks: rand() < 0.06 ? pick(["Tool changed mid-shift", "First-off approved by QC", "Trial lot for a new drawing revision"]) : null,
          createdById: operator ?? headOf(m), createdAt: new Date(Math.min(shiftWindow(day, shift).end + 10 * 60_000, now)), // never ahead of the seed run
        });
      }
    });
  });
  for (let i = 0; i < logs.length; i += 200) await prisma.machineLog.createMany({ data: logs.slice(i, i + 200) });
}
