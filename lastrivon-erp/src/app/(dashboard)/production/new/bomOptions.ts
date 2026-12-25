import { isBomPickable } from "@/components/bom/lifecycle";

/**
 * BOM picker options for production batches and issue slips: active BOMs first (then by code).
 * An inactive BOM is an alternate kept inactive on purpose — it can still be picked, and a
 * production batch built from it records that in its notes (documents.ts, case "production").
 *
 * Round 3 (bomLifecycle):
 * - rows that carry a `status` drop out when it is DRAFT, UNDER_REVIEW, REJECTED or SUPERSEDED
 *   (not, or no longer, approved); rows without a status behave exactly as before;
 * - `{ projectId }` keeps STANDARD BOMs plus the BOMs of that project (`projectId: null` = standard
 *   only); without the option every project's BOMs are listed, as before;
 * - a project BOM's label names its project when the row carries `project.code`.
 */
export type BomOptionRow = {
  id: number;
  code: string;
  isActive: boolean;
  finishedItem: { name: string };
  status?: string | null;
  projectId?: number | null;
  project?: { code: string } | null;
};

export type BomOptionFilter = {
  /** Work context: keep standard BOMs plus this project's BOMs (null = standard only). */
  projectId?: number | null;
};

export function bomOptionLabel(b: BomOptionRow): string {
  const project = b.project?.code ? ` · ${b.project.code}` : "";
  return `${b.code} → ${b.finishedItem.name}${project}${b.isActive ? "" : " (inactive alternate)"}`;
}

export function bomSelectOptions(boms: readonly BomOptionRow[], filter: BomOptionFilter = {}): { value: number; label: string }[] {
  const scoped = filter.projectId !== undefined;
  return boms
    .filter((b) => isBomPickable(b.status))
    .filter((b) => !scoped || b.projectId === null || b.projectId === undefined || b.projectId === filter.projectId)
    .sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.code.localeCompare(b.code) || a.id - b.id)
    .map((b) => ({ value: b.id, label: bomOptionLabel(b) }));
}
