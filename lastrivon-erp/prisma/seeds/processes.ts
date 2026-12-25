import type { SeedCtx } from "./types";

type ProcessSeed = {
  code: string;
  name: string;
  description: string;
  dept: "MCH" | "FAB" | null;
  stage: string;
  sequence: number;
  hours: number;
  approval?: boolean;
};

/**
 * Process master per department and workflow stage (lib/processStages.ts).
 * The first nine codes already exist from prisma/seed.ts — they only get their
 * department / stage / sequence / hours; the rest are created. Inspection,
 * verification and testing steps need department-head approval.
 */
const PROCESSES: ProcessSeed[] = [
  // Shared steps (any department may add them as tasks)
  { code: "MAT-IN", name: "Material inward", description: "Receive raw material / customer material against the jobcard", dept: null, stage: "MATERIAL_INWARD", sequence: 10, hours: 0.5 },
  { code: "MAT-VER", name: "Material verification", description: "Check grade, size and mill test certificate before cutting", dept: null, stage: "MATERIAL_VERIFICATION", sequence: 10, hours: 0.5, approval: true },
  { code: "HYDRO", name: "Hydrostatic test", description: "Pressure test at 1.5x rated pressure, record the reading", dept: null, stage: "TESTING", sequence: 10, hours: 1, approval: true },
  { code: "RWK", name: "Rework", description: "Correct non-conforming parts as per the inspection report", dept: null, stage: "REWORK", sequence: 10, hours: 1 },
  { code: "DISP", name: "Dispatch", description: "Load, document and hand over to transport", dept: null, stage: "DISPATCH", sequence: 10, hours: 0.5 },

  // Machining (MCH)
  { code: "TURN", name: "Turning", description: "Cylindrical turning on lathe/turning centre", dept: "MCH", stage: "MACHINING", sequence: 10, hours: 2 },
  { code: "MILL", name: "Milling", description: "Face, profile and slot milling", dept: "MCH", stage: "MACHINING", sequence: 20, hours: 2 },
  { code: "VMC", name: "VMC machining", description: "Multi-face machining on the vertical machining centre", dept: "MCH", stage: "VMC_MACHINING", sequence: 10, hours: 3 },
  { code: "DRILL", name: "Drilling", description: "Hole making incl. peck cycles", dept: "MCH", stage: "OTHER_MACHINING", sequence: 10, hours: 1 },
  { code: "GRIND", name: "Grinding", description: "Surface and cylindrical finishing", dept: "MCH", stage: "SURFACE_FINISHING", sequence: 10, hours: 1.5 },
  { code: "DEBURR", name: "Deburring", description: "Remove burrs and sharp edges after machining", dept: "MCH", stage: "SURFACE_FINISHING", sequence: 20, hours: 0.5 },
  { code: "MCH-MARK", name: "Part marking", description: "Punch / laser mark part number and heat number", dept: "MCH", stage: "MARKING", sequence: 10, hours: 0.25 },
  { code: "INSP", name: "Inspection", description: "In-process and final quality check", dept: "MCH", stage: "INSPECTION", sequence: 10, hours: 0.5, approval: true },

  // Fabrication & Welding (FAB)
  { code: "FAB-CUT", name: "Plate cutting", description: "Profile / plate and section cutting to the cutting list", dept: "FAB", stage: "CUTTING", sequence: 10, hours: 1 },
  { code: "FAB", name: "Fabrication", description: "Bending, forming, press work", dept: "FAB", stage: "FORMING", sequence: 10, hours: 2 },
  { code: "FITUP", name: "Fit-up", description: "Tack and fit-up as per the assembly drawing", dept: "FAB", stage: "FABRICATION", sequence: 10, hours: 1.5 },
  { code: "WELD", name: "Welding", description: "MIG/TIG joining of fabrications", dept: "FAB", stage: "FABRICATION", sequence: 20, hours: 3 },
  { code: "BLAST", name: "Shot blasting", description: "Surface preparation before painting", dept: "FAB", stage: "SURFACE_TREATMENT", sequence: 10, hours: 1 },
  { code: "PAINT", name: "Painting", description: "Primer and finish coat as per the paint specification", dept: "FAB", stage: "SURFACE_TREATMENT", sequence: 20, hours: 2 },
  { code: "ASSY", name: "Assembly", description: "Sub-assembly and final assembly", dept: "FAB", stage: "ASSEMBLY", sequence: 10, hours: 2 },
  { code: "WELD-INSP", name: "Weld inspection", description: "Visual and DP test of welds", dept: "FAB", stage: "INSPECTION", sequence: 10, hours: 0.5, approval: true },
  { code: "PACK", name: "Packing", description: "Preservation and dispatch packing", dept: "FAB", stage: "PACKING", sequence: 10, hours: 0.5 },
];

export async function seedProcesses(ctx: SeedCtx): Promise<void> {
  for (const row of PROCESSES) {
    const departmentId = row.dept ? ctx.deptIds[row.dept] ?? null : null;
    const routing = {
      departmentId,
      stage: row.stage,
      sequence: row.sequence,
      standardHours: row.hours,
      requiresApproval: row.approval ?? false,
      isActive: true,
    };
    await ctx.prisma.process.upsert({
      where: { code: row.code },
      // Existing rows (the nine from seed.ts) keep their name/description.
      update: routing,
      create: { code: row.code, name: row.name, description: row.description, ...routing },
    });
  }
}
