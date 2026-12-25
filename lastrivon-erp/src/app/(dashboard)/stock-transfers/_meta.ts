/**
 * Stock transfers (round 3 · A4): labels, limits and the pure warehouse-kind rules shared by the API
 * (src/server/api/stockTransfers.ts) and the create / edit form. Client-safe: no Prisma, no server
 * imports, so "use client" components may import it.
 */
import type { StockTransferStatus } from "@prisma/client";
import { WAREHOUSE_KIND_LABELS, type WarehouseKindKey } from "@/lib/warehouseKindMeta";

export const TRANSFER_PREFIX = "ST";

export const TRANSFER_STATUSES = ["DRAFT", "POSTED", "CANCELLED"] as const satisfies readonly StockTransferStatus[];
export type TransferStatusKey = (typeof TRANSFER_STATUSES)[number];

export const TRANSFER_STATUS_LABELS: Record<TransferStatusKey, string> = {
  DRAFT: "Draft",
  POSTED: "Posted",
  CANCELLED: "Cancelled",
};

/** Normal lifecycle for the status stepper; CANCELLED is shown as the terminal marker. */
export const TRANSFER_STEPS: { key: TransferStatusKey; label: string }[] = [
  { key: "DRAFT", label: "Draft" },
  { key: "POSTED", label: "Posted" },
];

export function isTransferStatus(v: unknown): v is TransferStatusKey {
  return typeof v === "string" && (TRANSFER_STATUSES as readonly string[]).includes(v);
}

/** Limits (the API enforces the same numbers). */
export const TRANSFER_MAX_LINES = 200;
export const TRANSFER_REASON_MIN = 3;
export const TRANSFER_REASON_MAX = 500;
export const TRANSFER_LINE_NOTES_MAX = 300;

/** Stores whose stock is blocked: stock may leave them only with the QC sign-off right. */
export const BLOCKED_KINDS: readonly WarehouseKindKey[] = ["QC_HOLD", "REJECTED"];

export function isBlockedKind(kind: string | null | undefined): boolean {
  return (BLOCKED_KINDS as readonly string[]).includes(kind ?? "");
}

/** Messages shared by the form and the API (tests match on them). */
export const TRANSFER_MSG = {
  same: "The source and destination must be different warehouses",
  wipTo: "Use an issue slip to move material to the shop floor",
  wipFrom: "Use an issue slip to move material to the shop floor, and an issue slip return to bring it back to a store",
  lotTracked: "Move lot-tracked items from the lot screen",
  serialTracked: "Move serial-tracked items from the lot screen",
  future: "A stock transfer cannot be dated in the future",
  noLines: "Add at least one item to move",
} as const;

const kindLabel = (k: WarehouseKindKey) => WAREHOUSE_KIND_LABELS[k] ?? k;

/**
 * The warehouse-kind rule of a transfer, or null when the pair is allowed:
 * - the shop floor (WIP) is fed by issue slips and their returns, never by a transfer;
 * - everything else may move, but see `transferNeedsReason` / `transferNeedsSignoff`.
 */
export function kindPairError(fromKind: WarehouseKindKey, toKind: WarehouseKindKey): string | null {
  if (toKind === "WIP") return TRANSFER_MSG.wipTo;
  if (fromKind === "WIP") return TRANSFER_MSG.wipFrom;
  return null;
}

/** A reason is required whenever stock enters or leaves a QC-hold or rejection store. */
export function transferNeedsReason(fromKind: WarehouseKindKey, toKind: WarehouseKindKey): boolean {
  return isBlockedKind(fromKind) || isBlockedKind(toKind);
}

/** Posting takes stock out of a blocked store: the poster needs the QC sign-off right. */
export function transferNeedsSignoff(fromKind: WarehouseKindKey): boolean {
  return isBlockedKind(fromKind);
}

/** Cancelling a posted transfer takes stock back out of its destination: a blocked destination needs QC sign-off. */
export function cancelNeedsSignoff(toKind: WarehouseKindKey): boolean {
  return isBlockedKind(toKind);
}

/** "Give the reason for moving stock out of QC hold" and similar. */
export function reasonRequiredMessage(fromKind: WarehouseKindKey, toKind: WarehouseKindKey): string {
  if (isBlockedKind(fromKind)) return `Give the reason for moving stock out of the ${kindLabel(fromKind).toLowerCase()}`;
  return `Give the reason for moving stock into the ${kindLabel(toKind).toLowerCase()}`;
}

/**
 * Two stores registered under different GSTINs are distinct persons under GST: moving goods
 * between them is a supply (tax invoice or branch-transfer challan), not a stock transfer.
 * `gstin` is each store's own GSTIN, else the company GSTIN; unknown on either side = allowed.
 */
export function gstinPairError(
  from: { code: string; gstin: string | null },
  to: { code: string; gstin: string | null },
): string | null {
  const a = (from.gstin ?? "").trim().toUpperCase();
  const b = (to.gstin ?? "").trim().toUpperCase();
  if (!a || !b || a === b) return null;
  return `${from.code} (GSTIN ${a}) and ${to.code} (GSTIN ${b}) are separate GST registrations: moving stock between them is a supply. Raise a tax invoice or a branch-transfer delivery challan instead of a stock transfer`;
}
