/** Canonical comparison for linked customer-material rows. */
export function normalizeMaterialDescription(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

export function normalizeMaterialUom(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, "").toUpperCase();
}

export function normalizeLotBatch(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toUpperCase();
}

/**
 * Item ID is authoritative whenever either side has one. A legacy one-sided ID
 * is retained for backwards compatibility; when neither side has an ID, the
 * normalized description and UoM must match. Lot/batch is an additional check
 * whenever both rows provide it.
 */
export function materialIdentityMatches(
  requested: { itemId?: number | null; itemDescription?: string | null; uom?: string | null; lotBatchNo?: string | null },
  inward: { itemId?: number | null; itemDescription?: string | null; uom?: string | null; lotBatchNo?: string | null },
): boolean {
  const requestedItemId = requested.itemId ?? null;
  const inwardItemId = inward.itemId ?? null;
  if (requestedItemId || inwardItemId) {
    if (requestedItemId && inwardItemId && requestedItemId !== inwardItemId) return false;
  } else if (
    normalizeMaterialDescription(requested.itemDescription) !== normalizeMaterialDescription(inward.itemDescription)
    || normalizeMaterialUom(requested.uom) !== normalizeMaterialUom(inward.uom)
  ) return false;

  const requestedLot = normalizeLotBatch(requested.lotBatchNo);
  const inwardLot = normalizeLotBatch(inward.lotBatchNo);
  return !requestedLot || !inwardLot || requestedLot === inwardLot;
}
