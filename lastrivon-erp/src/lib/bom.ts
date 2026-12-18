import { HttpError } from "./api";
import { prisma, type DbClient } from "./db";

export type BomExplosionNode = {
  bomId: number;
  code: string;
  name: string;
  itemId: number;
  itemCode: string;
  itemName: string;
  qtyPerUnit: number;
  requiredQty: number;
  path: string;
  children: BomExplosionNode[];
};

export type BomLeafRequirement = {
  itemId: number;
  itemCode: string;
  itemName: string;
  qtyPlanned: number;
  bomItemId: number;
  bomPath: string;
};

const round3 = (value: number) => Math.round((value + Number.EPSILON) * 1000) / 1000;

/**
 * Explode a BOM through every nested subassembly. Only leaf items are consumption
 * requirements; intermediate assemblies remain visible in the returned tree.
 * Cycles, excessive depth and runaway BOMs fail closed before production is planned.
 */
export async function explodeBom(
  bomId: number,
  quantity: number,
  db: DbClient = prisma,
): Promise<{ tree: BomExplosionNode; leaves: BomLeafRequirement[] }> {
  if (!Number.isSafeInteger(bomId) || bomId <= 0) throw new HttpError("Select a valid BOM", 400);
  if (!Number.isFinite(quantity) || quantity <= 0) throw new HttpError("BOM explosion quantity must be greater than zero", 422);
  const leaves: BomLeafRequirement[] = [];
  let visited = 0;

  async function walk(id: number, qty: number, ancestors: number[], path: string[], depth: number, qtyPerUnit: number): Promise<BomExplosionNode> {
    if (depth > 32) throw new HttpError("BOM nesting exceeds 32 levels; check the subassembly links", 422);
    if (ancestors.includes(id)) {
      throw new HttpError(`Circular BOM detected: ${[...path, `BOM #${id}`].join(" → ")}`, 422);
    }
    if (++visited > 5000) throw new HttpError("BOM explosion exceeds 5,000 nodes; split the BOM into smaller assemblies", 422);
    const bom = await db.bom.findUnique({
      where: { id },
      include: { finishedItem: { select: { id: true, code: true, name: true } }, items: { include: { item: { select: { id: true, code: true, name: true } } }, orderBy: { id: "asc" } } },
    });
    if (!bom) throw new HttpError(`BOM #${id} not found`, 404);
    const requiredQty = round3(qty);
    const currentPath = [...path, `${bom.finishedItem.code} (${bom.code})`];
    const children: BomExplosionNode[] = [];

    for (const line of bom.items) {
      const lineQty = Number(line.qty);
      if (!Number.isFinite(lineQty) || lineQty <= 0) throw new HttpError(`BOM ${bom.code} has an invalid quantity for ${line.item.code}`, 422);
      const required = round3(lineQty * qty);
      const childBoms = await db.bom.findMany({
        where: { finishedItemId: line.itemId },
        select: { id: true, code: true },
        orderBy: { id: "asc" },
        take: 2,
      });
      if (childBoms.length > 1) {
        throw new HttpError(`Item ${line.item.code} has multiple child BOMs (${childBoms.map((bom) => bom.code).join(", ")}); keep one unambiguous recursive BOM per item`, 422);
      }
      if (childBoms.length === 1) {
        children.push(await walk(childBoms[0].id, required, [...ancestors, id], currentPath, depth + 1, lineQty));
      } else {
        const bomPath = [...currentPath, line.item.code].join(" → ");
        leaves.push({
          itemId: line.itemId,
          itemCode: line.item.code,
          itemName: line.item.name,
          qtyPlanned: required,
          bomItemId: line.id,
          bomPath,
        });
        // A leaf is represented as a lightweight node so the UI can show the full tree.
        children.push({
          bomId: 0,
          code: "LEAF",
          name: line.item.name,
          itemId: line.itemId,
          itemCode: line.item.code,
          itemName: line.item.name,
          qtyPerUnit: lineQty,
          requiredQty: required,
          path: bomPath,
          children: [],
        });
      }
    }

    return {
      bomId: bom.id,
      code: bom.code,
      name: bom.name,
      itemId: bom.finishedItem.id,
      itemCode: bom.finishedItem.code,
      itemName: bom.finishedItem.name,
      qtyPerUnit: round3(qtyPerUnit),
      requiredQty,
      path: currentPath.join(" → "),
      children,
    };
  }

  const tree = await walk(bomId, quantity, [], [], 0, 1);
  if (!leaves.length) throw new HttpError(`BOM #${bomId} has no leaf materials to consume`, 422);
  return { tree, leaves };
}
