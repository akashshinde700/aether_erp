/**
 * Warehouse kinds (round 3): the kind list, labels, the well-known-code fallback and the nettable
 * rule. Pure and client-safe (no Prisma, no server imports), so "use client" components (warehouse
 * master, stock screens) import from here. The DB helpers (`nettableWarehouseIds`,
 * `ensureSpecialWarehouse`) live in ./warehouseKind, which re-exports everything below.
 *
 * Warehouse.kind defaults to STORE and the test databases are built from migrations with no seed,
 * so every rule reads the kind through `effectiveKind()`.
 */
import type { WarehouseKind } from "@prisma/client";

export const WAREHOUSE_KINDS = [
  "STORE",
  "RAW_MATERIAL",
  "FINISHED_GOODS",
  "WIP",
  "QC_HOLD",
  "REJECTED",
  "DISPATCH",
] as const satisfies readonly WarehouseKind[];

export type WarehouseKindKey = (typeof WAREHOUSE_KINDS)[number];

export const WAREHOUSE_KIND_LABELS: Record<WarehouseKindKey, string> = {
  STORE: "General store",
  RAW_MATERIAL: "Raw material",
  FINISHED_GOODS: "Finished goods",
  WIP: "Shop floor (WIP)",
  QC_HOLD: "QC hold",
  REJECTED: "Rejection store",
  DISPATCH: "Dispatch",
};

/** Kind implied by a well-known warehouse code when Warehouse.kind is still the STORE default. */
export const KIND_BY_CODE: Readonly<Record<string, WarehouseKindKey>> = Object.freeze({
  "WH-RM": "RAW_MATERIAL",
  "WH-FG": "FINISHED_GOODS",
  "WH-BAY": "WIP",
  "WH-DISP": "DISPATCH",
  "WH-QC": "QC_HOLD",
  "WH-REJ": "REJECTED",
  "WH-MAIN": "STORE",
});

/** Kinds that never count as available stock. */
export const NON_NETTABLE_KINDS: readonly WarehouseKindKey[] = ["WIP", "QC_HOLD", "REJECTED"];

export function isWarehouseKind(v: unknown): v is WarehouseKindKey {
  return typeof v === "string" && (WAREHOUSE_KINDS as readonly string[]).includes(v);
}

/** An explicit non-STORE kind, else the kind implied by the code (KIND_BY_CODE), else STORE. */
export function effectiveKind(w: { kind?: string | null; code?: string | null }): WarehouseKindKey {
  if (w.kind && w.kind !== "STORE" && isWarehouseKind(w.kind)) return w.kind;
  const byCode = w.code ? KIND_BY_CODE[w.code.trim().toUpperCase()] : undefined;
  return byCode ?? "STORE";
}

/** False for WIP, QC_HOLD and REJECTED (shop floor and blocked stock are not available). */
export function isNettable(kind: string | null | undefined): boolean {
  return !(NON_NETTABLE_KINDS as readonly string[]).includes(kind ?? "STORE");
}
