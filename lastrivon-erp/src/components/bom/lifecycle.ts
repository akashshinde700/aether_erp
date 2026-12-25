/**
 * BOM lifecycle (round 3): status and kind labels, the detail-page stepper, the picker rule and
 * revision codes. Pure and client-safe (no Prisma, no server imports): the BOM pages, the BOM pickers
 * (production/new/bomOptions.ts) and the server (src/server/api/boms.ts) all read it.
 *
 * Lifecycle: DRAFT → UNDER_REVIEW → APPROVED (or REJECTED → edit → resubmit); "Revise" copies an
 * APPROVED BOM to a new DRAFT revision, and approving that revision marks the old one SUPERSEDED.
 * Legacy BOMs (and every BOM created while Company.requireBomApproval is off) are APPROVED.
 */

export const BOM_STATUSES = ["DRAFT", "UNDER_REVIEW", "APPROVED", "SUPERSEDED", "REJECTED"] as const;
export type BomStatusKey = (typeof BOM_STATUSES)[number];

export const BOM_STATUS_LABEL: Record<BomStatusKey, string> = {
  DRAFT: "Draft",
  UNDER_REVIEW: "Under review",
  APPROVED: "Approved",
  SUPERSEDED: "Superseded",
  REJECTED: "Rejected",
};

export const BOM_KINDS = ["STANDARD", "PROJECT"] as const;
export type BomKindKey = (typeof BOM_KINDS)[number];

export const BOM_KIND_LABEL: Record<BomKindKey, string> = {
  STANDARD: "Standard",
  PROJECT: "Project",
};

/** Statuses still being prepared: never the active BOM, never offered in pickers. */
export const BOM_UNAPPROVED_STATUSES: readonly BomStatusKey[] = ["DRAFT", "UNDER_REVIEW", "REJECTED"];

/** Statuses the BOM pickers drop (not, or no longer, approved for use). */
export const BOM_UNPICKABLE_STATUSES: readonly BomStatusKey[] = ["DRAFT", "UNDER_REVIEW", "REJECTED", "SUPERSEDED"];

/** Statuses whose lines may be edited in place whatever the controls say. */
export const BOM_DRAFT_STATUSES: readonly BomStatusKey[] = ["DRAFT", "REJECTED"];

/** Process-loss allowance cap per BOM line (the zod schema still says 0-100 first). */
export const MAX_SCRAP_PCT = 50;

/** Longest BOM code (BomItem codes are validated by CODE_RE in src/server/api/boms.ts). */
export const BOM_CODE_MAX = 40;

export function bomStatusLabel(status: string | null | undefined): string {
  return (status && BOM_STATUS_LABEL[status as BomStatusKey]) || "Approved";
}

/**
 * May a BOM with this status be picked for production, issue slips or work orders? Rows without a
 * status (legacy callers that do not select it) behave as before: pickable.
 */
export function isBomPickable(status: string | null | undefined): boolean {
  return !status || !(BOM_UNPICKABLE_STATUSES as readonly string[]).includes(status);
}

/** True for DRAFT / UNDER_REVIEW / REJECTED: the BOM has not been approved yet. */
export function isBomUnapproved(status: string | null | undefined): boolean {
  return !!status && (BOM_UNAPPROVED_STATUSES as readonly string[]).includes(status);
}

/** "BOM-FL-DN50/R3" → "BOM-FL-DN50" (the code without its revision suffix). */
export function revisionBase(code: string): string {
  return code.trim().toUpperCase().replace(/\/R\d+$/, "") || "BOM";
}

/**
 * Code of revision `revision` of a BOM: `${base}/R${n}`, the base shortened so the result stays
 * within 36 characters (room for a "-2" suffix when the code is already taken).
 */
export function revisionCode(code: string, revision: number): string {
  const suffix = `/R${Math.max(1, Math.trunc(revision))}`;
  const base = revisionBase(code).slice(0, 36 - suffix.length).replace(/[-/_.]+$/, "");
  return `${base || "BOM"}${suffix}`;
}

/** Stepper shown on the BOM detail page (REJECTED is drawn on the review step). */
export const BOM_STEPS: readonly { key: BomStatusKey; label: string }[] = [
  { key: "DRAFT", label: "Draft" },
  { key: "UNDER_REVIEW", label: "Under review" },
  { key: "APPROVED", label: "Approved" },
  { key: "SUPERSEDED", label: "Superseded" },
];

/** Index of the current step in BOM_STEPS (REJECTED sits on the review step). */
export function bomStepIndex(status: string | null | undefined): number {
  if (status === "REJECTED") return 1;
  const i = BOM_STEPS.findIndex((s) => s.key === status);
  return i < 0 ? 2 : i;
}
