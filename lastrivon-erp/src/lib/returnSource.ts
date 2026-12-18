import { HttpError } from "./api";

export type ReturnSourceLine = { id: number; itemId: number; qty: unknown };
export type PriorReturnSourceLine = { itemId: number; qty: unknown; sourceId: number | null };

const r3 = (value: number) => Math.round(value * 1000) / 1000;

function addQty(map: Map<number, number>, id: number, qty: number): void {
  map.set(id, r3((map.get(id) ?? 0) + qty));
}

/** Subtract linked prior returns first, then conservatively allocate legacy item-only rows. */
export function remainingQuantities<T extends ReturnSourceLine>(
  sources: T[],
  prior: PriorReturnSourceLine[],
  relevantItems: Set<number>,
  label: string,
  strict = true,
): Map<number, number> {
  const remaining = new Map(sources.map((line) => [line.id, r3(Number(line.qty))]));
  const relevant = prior.filter((line) => relevantItems.has(line.itemId));
  for (const line of relevant) {
    if (line.sourceId === null) continue;
    if (!remaining.has(line.sourceId)) {
      if (strict) throw new HttpError(`${label} return references a line outside its source document`, 409);
      continue;
    }
    addQty(remaining, line.sourceId, -r3(Number(line.qty)));
  }
  const legacyByItem = new Map<number, number>();
  for (const line of relevant) {
    if (line.sourceId !== null) continue;
    addQty(legacyByItem, line.itemId, r3(Number(line.qty)));
  }
  for (const [itemId, legacyQty] of legacyByItem) {
    let left = legacyQty;
    for (const source of sources.filter((line) => line.itemId === itemId)) {
      const available = Math.max(0, remaining.get(source.id) ?? 0);
      const take = r3(Math.min(available, left));
      if (take > 0) {
        addQty(remaining, source.id, -take);
        left = r3(left - take);
      }
      if (left <= 0.0005) break;
    }
    if (strict && left > 0.001) {
      throw new HttpError(`${label} legacy returns for item ${itemId} exceed its source lines; repair lineage before adding another return`, 409);
    }
  }
  return remaining;
}
