// The plant's 17-stage manufacturing workflow, in shop-floor order (UTech parity).
// Process.stage and JobcardOperation.stage store the key; the number is its position.

export const PROCESS_STAGES = [
  { key: "MATERIAL_INWARD", label: "Material Inward" },
  { key: "MATERIAL_VERIFICATION", label: "Material Verification" },
  { key: "CUTTING", label: "Cutting" },
  { key: "FORMING", label: "Forming" },
  { key: "FABRICATION", label: "Fabrication" },
  { key: "MACHINING", label: "Machining" },
  { key: "VMC_MACHINING", label: "VMC Machining" },
  { key: "OTHER_MACHINING", label: "Other Machining" },
  { key: "SURFACE_FINISHING", label: "Surface Finishing" },
  { key: "SURFACE_TREATMENT", label: "Surface Treatment" },
  { key: "MARKING", label: "Marking" },
  { key: "ASSEMBLY", label: "Assembly" },
  { key: "INSPECTION", label: "Inspection / Quality" },
  { key: "TESTING", label: "Testing" },
  { key: "REWORK", label: "Rework" },
  { key: "PACKING", label: "Packing" },
  { key: "DISPATCH", label: "Dispatch" },
] as const;

export type ProcessStageKey = (typeof PROCESS_STAGES)[number]["key"];

export const PROCESS_STAGE_KEYS: readonly string[] = PROCESS_STAGES.map((s) => s.key);

/** Stages whose steps normally need a department-head sign-off. */
export const APPROVAL_STAGES: readonly string[] = ["MATERIAL_VERIFICATION", "INSPECTION", "TESTING"];

export function isProcessStage(value: unknown): value is ProcessStageKey {
  return typeof value === "string" && PROCESS_STAGE_KEYS.includes(value);
}

/** 1-based position in the workflow, or null for an unknown / empty stage. */
export function stageNumber(stage: string | null | undefined): number | null {
  if (!stage) return null;
  const i = PROCESS_STAGE_KEYS.indexOf(stage);
  return i === -1 ? null : i + 1;
}

/** "6. Machining"; "Other" when no stage is set. */
export function stageLabel(stage: string | null | undefined): string {
  if (!stage) return "Other";
  const found = PROCESS_STAGES.find((s) => s.key === stage);
  if (!found) return stage;
  return `${stageNumber(stage)}. ${found.label}`;
}

/** Sort comparator: by stage order (unknown last), then sequence, then name. */
export function compareByStage(
  a: { stage?: string | null; sequence?: number | null; name?: string; processName?: string },
  b: { stage?: string | null; sequence?: number | null; name?: string; processName?: string },
): number {
  const sa = stageNumber(a.stage) ?? 99;
  const sb = stageNumber(b.stage) ?? 99;
  if (sa !== sb) return sa - sb;
  const qa = a.sequence ?? 0;
  const qb = b.sequence ?? 0;
  if (qa !== qb) return qa - qb;
  return String(a.name ?? a.processName ?? "").localeCompare(String(b.name ?? b.processName ?? ""));
}
