// Jobcard 6-item checklist + progress calculation (SQLite stores checklist as JSON text).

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
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length && validateChecklistPayload(parsed)) {
        return parsed;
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
  if (jc.status === "COMPLETED") return 100;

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

export type WorkProgress = {
  percent: number;
  /** What the percentage is based on, for the "how is this calculated" hint. */
  basis: "completed" | "work" | "checklist" | "status";
  done: number;
  total: number;
};

/**
 * UTech-style progress that also counts drawing work: operations (SKIPPED
 * excluded) plus the leaf drawing assignments (CANCELLED excluded) — a leaf is
 * an assignment nobody delegated further, i.e. the actual hands-on work. Falls
 * back to the 6-item checklist, then to workStatus, like computeProgress.
 */
export function computeWorkProgress(
  jc: { status: string; workStatus: string | null; checklist: string | null; operations?: { status: string }[] },
  leafAssignments: { status: string }[] = [],
): WorkProgress {
  const ops = (jc.operations ?? []).filter((op) => op.status !== "SKIPPED");
  const work = leafAssignments.filter((a) => a.status !== "CANCELLED");
  const total = ops.length + work.length;
  const done = ops.filter((op) => op.status === "COMPLETED").length + work.filter((a) => a.status === "COMPLETED").length;
  if (jc.status === "COMPLETED") return { percent: 100, basis: "completed", done: total, total };
  if (total) return { percent: Math.round((done / total) * 100), basis: "work", done, total };
  const checklist = effectiveChecklist(jc.checklist);
  const checked = checklist.filter((i) => i.done).length;
  if (checked > 0) return { percent: Math.round((checked / checklist.length) * 100), basis: "checklist", done: checked, total: checklist.length };
  return { percent: WORK_STATUS_PROGRESS[jc.workStatus ?? "NOT_STARTED"] ?? 0, basis: "status", done: 0, total: 0 };
}

/** Rejects a payload whose key-set does not exactly match the fixed checklist. */
export function validateChecklistPayload(arr: unknown): arr is ChecklistItem[] {
  if (!Array.isArray(arr) || arr.length !== CHECKLIST_KEYS.length) return false;
  const keys: string[] = [];
  for (const item of arr) {
    if (typeof item !== "object" || item === null) return false;
    const rec = item as Record<string, unknown>;
    if (typeof rec.key !== "string" || typeof rec.label !== "string" || typeof rec.done !== "boolean") {
      return false;
    }
    keys.push(rec.key);
  }
  keys.sort();
  return JSON.stringify(keys) === JSON.stringify([...CHECKLIST_KEYS].sort());
}
