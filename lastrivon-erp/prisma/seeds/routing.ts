import type { WorkCenterKind } from "@prisma/client";
import type { SeedCtx } from "./types";
import { applyRoutingTx, planApplyRouting } from "../../src/server/api/routing";

type WcSeed = {
  code: string;
  name: string;
  dept: "MCH" | "FAB" | null;
  kind: WorkCenterKind;
  hours: number;
  eff: number;
  cost: number;
  stations: number;
  machines: string[];
  remarks?: string;
};

/** Demo work centers of the machining (MCH) and fabrication (FAB) shops. Fictional rates. */
const WORK_CENTERS: WcSeed[] = [
  { code: "WC-VMC", name: "VMC machining cell", dept: "MCH", kind: "MACHINE", hours: 16, eff: 85, cost: 950, stations: 1, machines: ["MC-01"], remarks: "Two shifts; facing, drilling, milling and hub work" },
  { code: "WC-TURN", name: "CNC turning", dept: "MCH", kind: "MACHINE", hours: 16, eff: 85, cost: 750, stations: 1, machines: ["MC-02"], remarks: "Two shifts" },
  { code: "WC-GRIND", name: "Surface grinding", dept: "MCH", kind: "MACHINE", hours: 8, eff: 90, cost: 600, stations: 1, machines: ["MC-03"] },
  { code: "WC-DRILL", name: "Radial drilling", dept: "MCH", kind: "MACHINE", hours: 8, eff: 90, cost: 400, stations: 1, machines: ["MC-04"] },
  { code: "WC-BENCH", name: "Fitting and deburring bench", dept: "MCH", kind: "LABOUR", hours: 8, eff: 95, cost: 300, stations: 2, machines: [] },
  { code: "WC-QC", name: "Quality inspection", dept: "MCH", kind: "LABOUR", hours: 8, eff: 100, cost: 500, stations: 2, machines: [], remarks: "Inspection room with surface plate and gauges" },
  { code: "WC-PRESS", name: "Cutting and press shop", dept: "FAB", kind: "MACHINE", hours: 8, eff: 85, cost: 550, stations: 1, machines: ["FB-02"] },
  { code: "WC-WELD", name: "MIG welding bay", dept: "FAB", kind: "LABOUR", hours: 8, eff: 80, cost: 450, stations: 2, machines: ["FB-01"] },
  { code: "WC-ASSY", name: "Assembly and finishing", dept: "FAB", kind: "ASSEMBLY", hours: 8, eff: 95, cost: 350, stations: 3, machines: [] },
  { code: "WC-HT", name: "Heat treatment (job work)", dept: null, kind: "OUTSOURCE", hours: 24, eff: 100, cost: 0, stations: 1, machines: [], remarks: "Outsourced to an approved heat treater; capacity is the booked furnace slot" },
];

/** [sequence, operation, work center, process code, setup min, run min / unit, extra] */
type StepSeed = [number, string, string, string | null, number, number, { queue?: number; move?: number; inspect?: boolean; outsource?: { vendor: string; rate: number }; note?: string }?];

const ROUTINGS: { item: string; bom?: string; steps: StepSeed[] }[] = [
  {
    item: "FG-FLANGE-DN50-SS304",
    steps: [
      [10, "Material verification", "WC-QC", "MAT-VER", 5, 0.5, { note: "Check heat number against the mill test certificate" }],
      [20, "Facing & drilling", "WC-VMC", "VMC", 45, 6, { move: 15 }],
      [30, "Boring", "WC-TURN", "TURN", 30, 4],
      [40, "Grooving", "WC-TURN", "TURN", 20, 2.5],
      [50, "Deburring", "WC-BENCH", "DEBURR", 5, 1.5],
      [60, "Final inspection", "WC-QC", "INSP", 10, 3, { inspect: true, note: "Bore, PCD and face finish per DRG-FL-450" }],
    ],
  },
  {
    item: "FG-FLANGE-DN80-SS316",
    steps: [
      [10, "Material verification", "WC-QC", "MAT-VER", 5, 0.5],
      [20, "Facing & drilling", "WC-VMC", "VMC", 60, 9, { move: 15 }],
      [30, "Boring", "WC-TURN", "TURN", 40, 6],
      [40, "Grooving", "WC-TURN", "TURN", 25, 3.5],
      [50, "Deburring", "WC-BENCH", "DEBURR", 5, 2],
      [60, "Final inspection", "WC-QC", "INSP", 10, 4, { inspect: true, note: "Bore, PCD and face finish per DRG-FL-455" }],
    ],
  },
  {
    item: "FG-SHAFT-EN8-40",
    steps: [
      [10, "OD turning", "WC-TURN", "TURN", 30, 8],
      [20, "Keyway milling", "WC-VMC", "MILL", 40, 6],
      [30, "Surface grinding", "WC-GRIND", "GRIND", 25, 7, { queue: 60 }],
      [40, "Final inspection", "WC-QC", "INSP", 10, 3, { inspect: true }],
    ],
  },
  {
    item: "FG-GEAR-BLANK-EN19",
    steps: [
      [10, "Blanking", "WC-PRESS", "FAB", 30, 4],
      [20, "Hobbing", "WC-VMC", "VMC", 60, 18],
      [30, "Heat treatment", "WC-HT", null, 0, 12, { queue: 480, move: 240, outsource: { vendor: "S-0008", rate: 85 }, note: "Harden and temper to 28–32 HRC; return with the furnace chart" }],
      [40, "Hardness check", "WC-QC", "INSP", 5, 3, { inspect: true }],
    ],
  },
  {
    item: "FG-STUD-BOLT-KIT",
    steps: [
      [10, "Bar cutting", "WC-PRESS", "FAB-CUT", 10, 1],
      [20, "Threading", "WC-TURN", "TURN", 20, 2],
      [30, "Kit assembly", "WC-ASSY", "ASSY", 5, 4],
      [40, "Inspection", "WC-QC", "INSP", 5, 1, { inspect: true }],
    ],
  },
  {
    item: "FG-PIPE-SPOOL-SS304",
    steps: [
      [10, "Pipe cutting", "WC-PRESS", "FAB-CUT", 20, 15],
      [20, "Fit-up", "WC-ASSY", "FITUP", 30, 45],
      [30, "Welding", "WC-WELD", "WELD", 20, 90],
      [40, "Weld inspection", "WC-QC", "WELD-INSP", 10, 20, { inspect: true }],
      [50, "Hydrostatic test", "WC-QC", "HYDRO", 30, 25, { inspect: true }],
      [60, "Painting", "WC-ASSY", "PAINT", 15, 30, { queue: 240, note: "Primer and finish coat; allow drying time" }],
      [70, "Packing", "WC-ASSY", "PACK", 5, 10],
    ],
  },
  {
    // BOM-specific route: spools built from machined flange blanks get a final face skim.
    item: "FG-PIPE-SPOOL-SS304",
    bom: "BOM-PIPE-SPOOL-DN50",
    steps: [
      [10, "Pipe cutting", "WC-PRESS", "FAB-CUT", 20, 15],
      [20, "Fit-up with flange blanks", "WC-ASSY", "FITUP", 30, 45],
      [30, "Welding", "WC-WELD", "WELD", 20, 90],
      [40, "Flange face skim", "WC-VMC", "VMC", 30, 12],
      [50, "Weld inspection", "WC-QC", "WELD-INSP", 10, 20, { inspect: true }],
      [60, "Hydrostatic test", "WC-QC", "HYDRO", 30, 25, { inspect: true }],
      [70, "Packing", "WC-ASSY", "PACK", 5, 10],
    ],
  },
  {
    item: "SF-SHAFT-ROUGH",
    steps: [
      [10, "Rough turning", "WC-TURN", "TURN", 20, 6, { note: "Leave 1 mm grinding allowance on bearing seats" }],
    ],
  },
  {
    item: "FL-BLK-DN50",
    steps: [
      [10, "Blank turning", "WC-TURN", "TURN", 20, 5],
      [20, "PCD drilling", "WC-DRILL", "DRILL", 15, 3],
    ],
  },
];

/** Work center of an existing (seeded) jobcard operation, guessed from its name. */
const NAME_RULES: [RegExp, string][] = [
  [/heat\s*treat/i, "WC-HT"],
  [/facing|hobbing|keyway|milling|vmc/i, "WC-VMC"],
  [/boring|grooving|turning|threading/i, "WC-TURN"],
  [/grind/i, "WC-GRIND"],
  [/drill/i, "WC-DRILL"],
  [/blanking|cutting|press|bending/i, "WC-PRESS"],
  [/weld/i, "WC-WELD"],
  [/deburr/i, "WC-BENCH"],
  [/assembly/i, "WC-ASSY"],
  [/inspection|hardness|check/i, "WC-QC"],
];

/** Demo work centers (linked to machines and departments) and item routings. */
export async function seedRouting(ctx: SeedCtx): Promise<void> {
  const { prisma } = ctx;

  // ── work centers + machines ──
  const machineRows = await prisma.machine.findMany({ select: { id: true, code: true } });
  const machineId = new Map(machineRows.map((m) => [m.code, m.id]));
  const wcIds: Record<string, number> = {};
  for (const w of WORK_CENTERS) {
    const data = {
      name: w.name,
      departmentId: w.dept ? ctx.deptIds[w.dept] ?? null : null,
      kind: w.kind,
      capacityHoursPerDay: w.hours,
      efficiencyPct: w.eff,
      costPerHour: w.cost,
      parallelStations: w.stations,
      remarks: w.remarks ?? null,
      isActive: true,
    };
    const row = await prisma.workCenter.upsert({ where: { code: w.code }, update: data, create: { code: w.code, ...data } });
    wcIds[w.code] = row.id;
    const ids = w.machines.map((c) => machineId.get(c)).filter((v): v is number => v !== undefined);
    if (ids.length) await prisma.machine.updateMany({ where: { id: { in: ids } }, data: { workCenterId: row.id } });
  }

  // ── routings ──
  const processRows = await prisma.process.findMany({ select: { id: true, code: true, isActive: true } });
  const processId = new Map(processRows.filter((p) => p.isActive).map((p) => [p.code, p.id]));
  const itemRows = await prisma.item.findMany({ where: { code: { in: [...new Set(ROUTINGS.map((r) => r.item))] } }, select: { id: true, code: true } });
  const itemId = new Map(itemRows.map((i) => [i.code, i.id]));
  const bomRows = await prisma.bom.findMany({ where: { code: { in: ROUTINGS.map((r) => r.bom).filter((v): v is string => Boolean(v)) } }, select: { id: true, code: true, finishedItemId: true } });
  for (const route of ROUTINGS) {
    const iid = itemId.get(route.item);
    if (!iid) continue;
    const bom = route.bom ? bomRows.find((b) => b.code === route.bom && b.finishedItemId === iid) : null;
    if (route.bom && !bom) continue;
    const bomId = bom?.id ?? null;
    if (await prisma.routingOperation.count({ where: { itemId: iid, bomId } })) continue;
    for (const [sequence, operationName, wc, proc, setup, run, extra] of route.steps) {
      const vendorId = extra?.outsource ? ctx.partyIds[extra.outsource.vendor] ?? null : null;
      await prisma.routingOperation.create({
        data: {
          itemId: iid,
          bomId,
          sequence,
          operationName,
          workCenterId: wcIds[wc] ?? null,
          processId: proc ? processId.get(proc) ?? null : null,
          setupMinutes: setup,
          runMinutesPerUnit: run,
          queueMinutes: extra?.queue ?? 0,
          moveMinutes: extra?.move ?? 0,
          isOutsourced: Boolean(extra?.outsource),
          vendorId,
          outsourceRate: extra?.outsource ? extra.outsource.rate : null,
          inspectionRequired: extra?.inspect ?? false,
          instructions: extra?.note ?? null,
        },
      });
    }
  }

  // ── existing jobcard operations: place them on work centers so the capacity plan has load ──
  const ops = await prisma.jobcardOperation.findMany({ where: { workCenterId: null }, select: { id: true, processName: true } });
  for (const op of ops) {
    const code = NAME_RULES.find(([re]) => re.test(op.processName))?.[1];
    if (code && wcIds[code]) await prisma.jobcardOperation.update({ where: { id: op.id }, data: { workCenterId: wcIds[code] } });
  }

  // ── apply the DN80 routing to the draft DN80 jobcard (nothing started yet) ──
  const dn80 = itemId.get("FG-FLANGE-DN80-SS316");
  const draft = dn80
    ? await prisma.jobcard.findFirst({
        where: { itemId: dn80, status: "DRAFT" },
        orderBy: { id: "desc" },
        select: { id: true, operations: { where: { routingOperationId: { not: null } }, select: { id: true }, take: 1 } },
      })
    : null;
  const adminEmail = "admin@shreeforge.example.com";
  if (draft && draft.operations.length === 0) {
    const plan = await planApplyRouting(prisma, draft.id, { mode: "replace", schedule: true });
    if (plan.canApply) {
      await prisma.$transaction((tx) => applyRoutingTx(tx, draft.id, { mode: "replace", schedule: true }, { id: ctx.users[adminEmail] ?? null, email: adminEmail }));
    }
  }
}
