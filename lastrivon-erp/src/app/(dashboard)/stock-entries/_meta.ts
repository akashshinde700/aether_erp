/**
 * Stock entries (round 3 · B4 stockEntryControls): adjustment reason codes, their direction rules,
 * the warehouse-kind restriction and the lifecycle steps. Pure and client-safe (no Prisma client,
 * no server imports): the server rules in src/server/api/stockEntryFlow.ts and the create form
 * both read these, so the form can validate inline exactly as the API does.
 */
import type { StockAdjustReason, StockEntryStatus, StockEntryType } from "@prisma/client";

export const ADJUST_REASONS = [
  "PHYSICAL_COUNT",
  "DAMAGE",
  "EXPIRY",
  "THEFT_LOSS",
  "FOUND",
  "SCRAP",
  "OTHER",
] as const satisfies readonly StockAdjustReason[];

export type AdjustReasonKey = (typeof ADJUST_REASONS)[number];

/** A missing reason code on an ADJUSTMENT defaults to this (either direction is allowed). */
export const DEFAULT_ADJUST_REASON: AdjustReasonKey = "PHYSICAL_COUNT";

export const ADJUST_REASON_LABELS: Record<AdjustReasonKey, string> = {
  PHYSICAL_COUNT: "Physical count difference",
  DAMAGE: "Damage",
  EXPIRY: "Expiry",
  THEFT_LOSS: "Theft or loss",
  FOUND: "Found stock",
  SCRAP: "Scrap",
  OTHER: "Other (explain in notes)",
};

/** Which way each reason may move stock. */
export type AdjustDirection = "IN" | "OUT" | "EITHER";

export const REASON_DIRECTION: Record<AdjustReasonKey, AdjustDirection> = {
  PHYSICAL_COUNT: "EITHER",
  DAMAGE: "OUT",
  EXPIRY: "OUT",
  THEFT_LOSS: "OUT",
  FOUND: "IN",
  SCRAP: "OUT",
  OTHER: "EITHER",
};

export const REASON_HINTS: Record<AdjustReasonKey, string> = {
  PHYSICAL_COUNT: "Counted quantity differs from the books: add or remove the difference",
  DAMAGE: "Damaged material written off (removes stock)",
  EXPIRY: "Expired material written off (removes stock)",
  THEFT_LOSS: "Material missing or stolen (removes stock)",
  FOUND: "Material found that was not on the books (adds stock)",
  SCRAP: "Material scrapped (removes stock)",
  OTHER: "Any other reason: explain it in the notes (either direction)",
};

/** Warehouse kinds (effectiveKind) where stock may only change through a physical count or scrap. */
export const RESTRICTED_ADJUST_KINDS = ["WIP", "QC_HOLD", "REJECTED"] as const;
export const RESTRICTED_KIND_REASONS: readonly AdjustReasonKey[] = ["PHYSICAL_COUNT", "SCRAP"];

export function isAdjustReason(v: unknown): v is AdjustReasonKey {
  return typeof v === "string" && (ADJUST_REASONS as readonly string[]).includes(v);
}

export function isRestrictedKind(kind: string | null | undefined): boolean {
  return (RESTRICTED_ADJUST_KINDS as readonly string[]).includes(kind ?? "");
}

/** Reasons allowed in a warehouse of this (effective) kind. */
export function reasonsForKind(kind: string | null | undefined): AdjustReasonKey[] {
  return isRestrictedKind(kind) ? [...RESTRICTED_KIND_REASONS] : [...ADJUST_REASONS];
}

/**
 * The direction rule for an explicitly chosen reason, or null when every quantity fits.
 * FOUND adds stock; DAMAGE, EXPIRY, THEFT_LOSS and SCRAP remove it; PHYSICAL_COUNT and OTHER go
 * either way.
 */
export function directionError(reason: AdjustReasonKey, qtys: readonly number[]): string | null {
  const dir = REASON_DIRECTION[reason];
  if (dir === "IN" && qtys.some((q) => q < 0)) {
    return `"${ADJUST_REASON_LABELS[reason]}" adds stock: enter positive quantities`;
  }
  if (dir === "OUT" && qtys.some((q) => q > 0)) {
    return `"${ADJUST_REASON_LABELS[reason]}" removes stock: enter negative quantities`;
  }
  return null;
}

export const STOCK_ENTRY_TYPE_LABELS: Record<StockEntryType, string> = {
  OPENING: "Opening balance",
  ADJUSTMENT: "Adjustment",
};

export const STOCK_ENTRY_STATUS_LABELS: Record<StockEntryStatus, string> = {
  DRAFT: "Draft",
  PENDING_APPROVAL: "Pending approval",
  POSTED: "Posted",
  REJECTED: "Rejected",
  CANCELLED: "Cancelled",
};

/** Lifecycle shown on the detail page: Draft → (Pending approval →) Posted. */
export function stockEntrySteps(withApproval: boolean): { key: StockEntryStatus; label: string }[] {
  return withApproval
    ? [
        { key: "DRAFT", label: "Draft" },
        { key: "PENDING_APPROVAL", label: "Pending approval" },
        { key: "POSTED", label: "Posted" },
      ]
    : [
        { key: "DRAFT", label: "Draft" },
        { key: "POSTED", label: "Posted" },
      ];
}

/** Minimum length of a reject / cancel reason (the ReasonDialog default). */
export const REASON_MIN = 3;
/** Most lines one stock entry may carry. */
export const STOCK_ENTRY_MAX_LINES = 200;
