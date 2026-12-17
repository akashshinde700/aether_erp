// UTech jobcard checklist + progress logic, ported to Lastrivon (SQLite stores
// the checklist as JSON text; this module supplies the fixed default and the
// progress computation used by dashboards and detail pages).

export const CHECKLIST_ITEMS = [
  { key: "material", label: "Material Ready" },
  { key: "drawing", label: "Drawing Approved" },
  { key: "production", label: "Production Started" },
  { key: "quality", label: "Quality Check Done" },
  { key: "packing", label: "Packing Done" },
  { key: "dispatch", label: "Dispatched" },
] as const;

const CHECKLIST_KEYS = CHECKLIST_ITEMS.map((i) => i.key);

const WORK_STATUS_PROGRESS: Record<string, number> = {
  NOT_STARTED: 0,
  IN_PROGRESS: 33,
  TESTING: 66,
  COMPLETED: 100,
};

export type ChecklistItem = { key: string; label: string; done: boolean };

/** jc.checklist may be null (never set) — supply the fixed default. */
export function effectiveChecklist(raw: string | null): ChecklistItem[] {
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) {
        return parsed as ChecklistItem[];
      }
    } catch {
      /* fall through to default */
    }
  }
  return CHECKLIST_ITEMS.map((i) => ({ ...i, done: false }));
}

export function computeProgress(jc: {
  status: string;
  workStatus: string | null;
  checklist: string | null;
  operations?: { status: string }[];
}): number {
  // A completed project is 100% by definition.
  if (jc.status === "COMPLETED") return 100;

  // Once real operation tasks exist, they are the unit of work and supersede
  // the fixed checklist. Cancelled/skipped tasks are excluded.
  const tasks = Array.isArray(jc.operations)
    ? jc.operations.filter((t) => t.status !== "SKIPPED")
    : [];
  if (tasks.length) {
    const done = tasks.filter((t) => t.status === "COMPLETED").length;
    return Math.round((done / tasks.length) * 100);
  }
  const checklist = effectiveChecklist(jc.checklist);
  const checked = checklist.filter((i) => i.done).length;
  if (checked > 0) return Math.round((checked / checklist.length) * 100);
  return WORK_STATUS_PROGRESS[jc.workStatus ?? "NOT_STARTED"] ?? 0;
}

/** Rejects a payload whose key-set doesn't exactly match the fixed checklist. */
export function validateChecklistPayload(arr: any): boolean {
  if (!Array.isArray(arr)) return false;
  if (arr.length !== CHECKLIST_KEYS.length) return false;
  const keys = arr.map((i: any) => i && i.key).sort();
  if (JSON.stringify(keys) !== JSON.stringify([...CHECKLIST_KEYS].sort())) return false;
  return arr.every((i: any) => typeof i.done === "boolean" && typeof i.label === "string");
}
