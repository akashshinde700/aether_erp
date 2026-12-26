import { prisma } from "@/lib/db";
import { categoryTree } from "@/lib/categoryTree";

/**
 * Round 6 · masters: the UOM and category choices of the item form. Deactivated UOMs and
 * categories (or categories under a deactivated group) are not offered, except the one the item
 * already carries, which stays selectable so an edit never silently drops it. Categories are in tree
 * order and labelled with their full path ("Group › Category › Sub-category").
 */
export async function itemMasterOptions(current: { uomId?: number | null; categoryId?: number | null } = {}) {
  const [uomRows, categoryRows] = await Promise.all([
    prisma.uom.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true, name: true, isActive: true } }),
    prisma.itemCategory.findMany({ select: { id: true, name: true, parentId: true, isActive: true } }),
  ]);
  const uoms = uomRows
    .filter((u) => u.isActive || u.id === current.uomId)
    .map((u) => ({ id: u.id, code: u.code, name: u.isActive ? u.name : `${u.name} (inactive)` }));
  const active = new Map(categoryRows.map((c) => [c.id, c.isActive]));
  const categories = categoryTree(categoryRows)
    .filter((n) => n.id === current.categoryId || (n.isActive && n.ancestors.every((a) => active.get(a) !== false)))
    .map((n) => ({ id: n.id, name: n.isActive ? n.path : `${n.path} (inactive)` }));
  return { uoms, categories };
}
