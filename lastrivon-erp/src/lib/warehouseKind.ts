/**
 * Warehouse kinds (round 3). Warehouse.kind defaults to STORE, and the test databases are built from
 * migrations with no seed, so every rule reads the kind through `effectiveKind()`, which falls back
 * on the well-known seeded codes (WH-BAY is the shop floor even when nobody set its kind).
 *
 * - Nettable kinds count towards available stock / ATP; WIP, QC_HOLD and REJECTED do not.
 * - QC_HOLD and REJECTED stores are created on demand by `ensureSpecialWarehouse()` (the migration
 *   inserts no rows; the seed creates WH-QC and WH-REJ).
 */
import { prisma, type DbClient } from "./db";
import { HttpError } from "./api";
import { WAREHOUSE_KIND_LABELS, effectiveKind, isNettable, type WarehouseKindKey } from "./warehouseKindMeta";

// The kind list, labels, KIND_BY_CODE and the nettable rule live in the client-safe ./warehouseKindMeta
// ("use client" components import them from there: this module pulls in the database client).
// Re-exported so server code has one import.
export {
  WAREHOUSE_KINDS,
  WAREHOUSE_KIND_LABELS,
  KIND_BY_CODE,
  NON_NETTABLE_KINDS,
  isWarehouseKind,
  effectiveKind,
  isNettable,
} from "./warehouseKindMeta";
export type { WarehouseKindKey } from "./warehouseKindMeta";

/** Ids of warehouses whose effective kind is nettable (active ones unless `includeInactive`), ascending. */
export async function nettableWarehouseIds(db: DbClient = prisma, opts: { includeInactive?: boolean } = {}): Promise<number[]> {
  const rows = await db.warehouse.findMany({
    where: opts.includeInactive ? {} : { isActive: true },
    select: { id: true, code: true, kind: true },
    orderBy: { id: "asc" },
  });
  return rows.filter((w) => isNettable(effectiveKind(w))).map((w) => w.id);
}

const SPECIAL: Record<"QC_HOLD" | "REJECTED", { code: string; name: string }> = {
  QC_HOLD: { code: "WH-QC", name: "QC Hold" },
  REJECTED: { code: "WH-REJ", name: "Rejection Store" },
};

export type SpecialWarehouse = { id: number; code: string; name: string; kind: WarehouseKindKey };

/**
 * The store for QC-held or rejected stock, created on first use:
 * 1. the first active warehouse whose kind is `kind`;
 * 2. else the warehouse coded WH-QC / WH-REJ: 409 when it is inactive or set up as another kind;
 *    its kind is set when it is still the STORE default;
 * 3. else a new WH-QC "QC Hold" / WH-REJ "Rejection Store" (a concurrent create is re-read).
 */
export async function ensureSpecialWarehouse(kind: "QC_HOLD" | "REJECTED", db: DbClient = prisma): Promise<SpecialWarehouse> {
  const spec = SPECIAL[kind];
  const select = { id: true, code: true, name: true, kind: true, isActive: true } as const;
  const explicit = await db.warehouse.findFirst({ where: { kind, isActive: true }, orderBy: { id: "asc" }, select });
  if (explicit) return { id: explicit.id, code: explicit.code, name: explicit.name, kind };

  const label = WAREHOUSE_KIND_LABELS[kind];
  const adopt = async (w: { id: number; code: string; name: string; kind: string; isActive: boolean }): Promise<SpecialWarehouse> => {
    if (!w.isActive) {
      throw new HttpError(`Warehouse ${w.code} is inactive — reactivate it, or set another active warehouse's kind to ${label}`, 409);
    }
    if (w.kind !== kind) {
      if (w.kind !== "STORE") {
        throw new HttpError(`Warehouse ${w.code} is set up as ${WAREHOUSE_KIND_LABELS[w.kind as WarehouseKindKey] ?? w.kind} — set an active warehouse's kind to ${label}`, 409);
      }
      await db.warehouse.updateMany({ where: { id: w.id, kind: "STORE" }, data: { kind } });
    }
    return { id: w.id, code: w.code, name: w.name, kind };
  };

  const byCode = await db.warehouse.findUnique({ where: { code: spec.code }, select });
  if (byCode) return adopt(byCode);
  try {
    const created = await db.warehouse.create({ data: { code: spec.code, name: spec.name, kind }, select });
    return { id: created.id, code: created.code, name: created.name, kind };
  } catch (e) {
    if ((e as { code?: unknown })?.code === "P2002") {
      const again = await db.warehouse.findUnique({ where: { code: spec.code }, select });
      if (again) return adopt(again);
    }
    throw e;
  }
}
