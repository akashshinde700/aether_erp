/**
 * Round 6 · masters: units of measure and the item category tree.
 *
 *   GET    /uoms                   list with usage counts            items read   (masters.ts listResource)
 *   POST   /uoms                   create {code, name, isActive?}    items write  (masters.ts createMaster)
 *   PUT    /uoms/:id               edit code / name / isActive       items write  (masters.ts updateMaster)
 *   DELETE /uoms/:id               only while no item or BOM line uses it        (ext/itemMasters.ts)
 *   GET    /item-categories        tree order with depth, path and usage counts
 *   POST   /item-categories        create {name, parentId?, isActive?}
 *   PUT    /item-categories/:id    rename, move (parentId) or (de)activate
 *   DELETE /item-categories/:id    only while no item, sub-category or quality template uses it
 *
 * Rules
 * - UOM code: upper-cased, 1–15 letters / digits / . _ / -, unique. A used UOM is never deleted
 *   (409 — deactivate it instead); a deactivated UOM stays on the items that carry it but is no
 *   longer offered for new items (items.ts refuses it unless the item already has it).
 * - Category name: unique (case-insensitive), at most 80 characters. The tree has at most three
 *   levels (group › category › sub-category) and no cycles (lib/categoryTree placementProblem); a
 *   category is placed only under an active parent. Inactive categories (or ones under an inactive
 *   group) are hidden from the item form's picker but stay on the items that carry them.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth";
import { audit, HttpError, ok, posInt } from "@/lib/api";
import { parseBool } from "@/lib/validation";
import { categoryTree, placementProblem, type CategoryRow } from "@/lib/categoryTree";
import { auditMasterUpdate } from "./masterAudit";

export const UOM_CODE_RE = /^[A-Z0-9][A-Z0-9._/-]{0,14}$/;
export const UOM_NAME_MAX = 60;
export const CATEGORY_NAME_MAX = 80;
const UOM_AUDIT_KEYS = ["code", "name", "isActive"] as const;
const CATEGORY_AUDIT_KEYS = ["name", "parentId", "isActive"] as const;

const clean = (v: unknown) => (v === undefined || v === null ? "" : String(v)).replace(/\s+/g, " ").trim();

function uniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/* ───────────────────────── units of measure ───────────────────────── */

export type UomListRow = { id: number; code: string; name: string; isActive: boolean; items: number; bomLines: number };

export async function listUoms(): Promise<UomListRow[]> {
  const rows = await prisma.uom.findMany({ orderBy: { code: "asc" }, include: { _count: { select: { items: true, bomItems: true } } } });
  return rows.map((u) => ({ id: u.id, code: u.code, name: u.name, isActive: u.isActive, items: u._count.items, bomLines: u._count.bomItems }));
}

function uomCode(raw: unknown): string {
  const code = clean(raw).toUpperCase();
  if (!code) throw new HttpError("UOM code is required", 422);
  if (!UOM_CODE_RE.test(code)) throw new HttpError("UOM code may use letters, digits and . _ / - (1–15 characters, e.g. PCS, KG, SQ.M)", 422);
  return code;
}

function uomName(raw: unknown): string {
  const name = clean(raw);
  if (!name) throw new HttpError("UOM name is required", 422);
  if (name.length > UOM_NAME_MAX) throw new HttpError(`UOM name must be at most ${UOM_NAME_MAX} characters`, 422);
  return name;
}

export async function createUom(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const code = uomCode(body.code);
  const name = uomName(body.name);
  const isActive = body.isActive === undefined ? true : parseBool(body.isActive);
  try {
    const row = await prisma.$transaction(async (tx) => {
      if (await tx.uom.findUnique({ where: { code }, select: { id: true } })) throw new HttpError(`UOM ${code} already exists`, 409);
      const created = await tx.uom.create({ data: { code, name, isActive } });
      await audit(user.email, "CREATE", "Uom", created.id, tx, { userId: user.id, details: { code, name, isActive } });
      return created;
    });
    return ok({ id: row.id, code: row.code });
  } catch (err) {
    if (uniqueViolation(err)) throw new HttpError(`UOM ${code} already exists`, 409);
    throw err;
  }
}

export async function updateUom(rawId: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const id = posInt(rawId);
  if (!id) throw new HttpError("Invalid UOM id", 400);
  const data: Prisma.UomUpdateInput = {};
  if (body.code !== undefined) data.code = uomCode(body.code);
  if (body.name !== undefined) data.name = uomName(body.name);
  if (body.isActive !== undefined) data.isActive = parseBool(body.isActive);
  try {
    await prisma.$transaction(async (tx) => {
      const before = await tx.uom.findUnique({ where: { id }, include: { _count: { select: { items: true, bomItems: true } } } });
      if (!before) throw new HttpError("UOM not found", 404);
      if (data.code && data.code !== before.code) {
        // Documents keep the code as text: renaming a used UOM would print the old and new code side by side.
        if (before._count.items || before._count.bomItems) {
          throw new HttpError(`UOM ${before.code} is used by items or BOM lines — its code cannot change (edit the name, or add a new UOM)`, 409);
        }
        if (await tx.uom.findUnique({ where: { code: data.code as string }, select: { id: true } })) {
          throw new HttpError(`UOM ${data.code as string} already exists`, 409);
        }
      }
      const after = await tx.uom.update({ where: { id }, data });
      await auditMasterUpdate(tx, user, "Uom", id, before, after, UOM_AUDIT_KEYS);
    });
  } catch (err) {
    if (uniqueViolation(err)) throw new HttpError(`UOM ${String(data.code)} already exists`, 409);
    throw err;
  }
  return ok({ id });
}

export async function deleteUom(rawId: string, user: SessionUser): Promise<Response> {
  const id = posInt(rawId);
  if (!id) throw new HttpError("Invalid UOM id", 400);
  await prisma.$transaction(async (tx) => {
    const u = await tx.uom.findUnique({ where: { id }, include: { _count: { select: { items: true, bomItems: true } } } });
    if (!u) throw new HttpError("UOM not found", 404);
    const uses = [
      u._count.items ? `${u._count.items} item${u._count.items === 1 ? "" : "s"}` : "",
      u._count.bomItems ? `${u._count.bomItems} BOM line${u._count.bomItems === 1 ? "" : "s"}` : "",
    ].filter(Boolean);
    if (uses.length) throw new HttpError(`UOM ${u.code} is used by ${uses.join(" and ")} — deactivate it instead of deleting it`, 409);
    await tx.uom.delete({ where: { id } });
    await audit(user.email, "DELETE", "Uom", id, tx, { userId: user.id, details: { code: u.code, name: u.name } });
  });
  return ok({ id, deleted: true });
}

/* ───────────────────────── item categories ───────────────────────── */

export type CategoryListRow = CategoryRow & {
  depth: number;
  path: string;
  /** False when the category or one of its ancestors is inactive (hidden from pickers). */
  selectable: boolean;
  items: number;
  children: number;
  qualityTemplates: number;
};

export async function listCategories(): Promise<CategoryListRow[]> {
  const rows = await prisma.itemCategory.findMany({
    select: { id: true, name: true, parentId: true, isActive: true, _count: { select: { items: true, children: true, qualityTemplates: true } } },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return categoryTree(rows).map((n) => {
    const r = byId.get(n.id)!;
    return {
      id: n.id, name: n.name, parentId: n.parentId, isActive: n.isActive, depth: n.depth, path: n.path,
      selectable: n.isActive && n.ancestors.every((a) => byId.get(a)?.isActive !== false),
      items: r._count.items, children: r._count.children, qualityTemplates: r._count.qualityTemplates,
    };
  });
}

function categoryName(raw: unknown): string {
  const name = clean(raw);
  if (!name) throw new HttpError("Category name is required", 422);
  if (name.length > CATEGORY_NAME_MAX) throw new HttpError(`Category name must be at most ${CATEGORY_NAME_MAX} characters`, 422);
  return name;
}

/** undefined = not sent, null = top level (a group), else the parent id (400 when malformed). */
function parentOf(raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "") return null;
  const id = posInt(raw);
  if (!id) throw new HttpError("Invalid parent category", 422);
  return id;
}

type Tx = Prisma.TransactionClient;

async function assertNameFree(tx: Tx, name: string, exceptId: number | null): Promise<void> {
  const lower = name.toLowerCase();
  const clash = (await tx.itemCategory.findMany({ select: { id: true, name: true } }))
    .find((c) => c.id !== exceptId && c.name.trim().toLowerCase() === lower);
  if (clash) throw new HttpError(`A category named "${clash.name}" already exists`, 409);
}

async function assertPlacement(tx: Tx, id: number | null, parentId: number | null): Promise<void> {
  if (parentId === null) return;
  const rows = await tx.itemCategory.findMany({ select: { id: true, name: true, parentId: true, isActive: true } });
  const problem = placementProblem(rows, id, parentId);
  if (problem) throw new HttpError(problem, 422);
  const parent = rows.find((r) => r.id === parentId);
  if (parent && !parent.isActive) throw new HttpError(`${parent.name} is inactive — reactivate it before placing categories under it`, 422);
}

export async function createCategory(body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const name = categoryName(body.name);
  const parentId = parentOf(body.parentId) ?? null;
  const isActive = body.isActive === undefined ? true : parseBool(body.isActive);
  try {
    const row = await prisma.$transaction(async (tx) => {
      await assertNameFree(tx, name, null);
      await assertPlacement(tx, null, parentId);
      const created = await tx.itemCategory.create({ data: { name, parentId, isActive } });
      await audit(user.email, "CREATE", "ItemCategory", created.id, tx, { userId: user.id, details: { name, parentId, isActive } });
      return created;
    });
    return ok({ id: row.id });
  } catch (err) {
    if (uniqueViolation(err)) throw new HttpError(`A category named "${name}" already exists`, 409);
    throw err;
  }
}

export async function updateCategory(rawId: string, body: Record<string, unknown>, user: SessionUser): Promise<Response> {
  const id = posInt(rawId);
  if (!id) throw new HttpError("Invalid category id", 400);
  const name = body.name !== undefined ? categoryName(body.name) : undefined;
  const parentId = parentOf(body.parentId);
  const isActive = body.isActive !== undefined ? parseBool(body.isActive) : undefined;
  try {
    await prisma.$transaction(async (tx) => {
      const before = await tx.itemCategory.findUnique({ where: { id } });
      if (!before) throw new HttpError("Category not found", 404);
      if (name !== undefined && name !== before.name) await assertNameFree(tx, name, id);
      if (parentId !== undefined && parentId !== before.parentId) await assertPlacement(tx, id, parentId);
      const after = await tx.itemCategory.update({
        where: { id },
        data: { ...(name !== undefined ? { name } : {}), ...(parentId !== undefined ? { parentId } : {}), ...(isActive !== undefined ? { isActive } : {}) },
      });
      await auditMasterUpdate(tx, user, "ItemCategory", id, before, after, CATEGORY_AUDIT_KEYS);
    });
  } catch (err) {
    if (uniqueViolation(err)) throw new HttpError(`A category named "${name ?? ""}" already exists`, 409);
    throw err;
  }
  return ok({ id });
}

export async function deleteCategory(rawId: string, user: SessionUser): Promise<Response> {
  const id = posInt(rawId);
  if (!id) throw new HttpError("Invalid category id", 400);
  await prisma.$transaction(async (tx) => {
    const c = await tx.itemCategory.findUnique({ where: { id }, include: { _count: { select: { items: true, children: true, qualityTemplates: true } } } });
    if (!c) throw new HttpError("Category not found", 404);
    const n = c._count;
    const uses = [
      n.items ? `${n.items} item${n.items === 1 ? "" : "s"}` : "",
      n.children ? `${n.children} sub-categor${n.children === 1 ? "y" : "ies"}` : "",
      n.qualityTemplates ? `${n.qualityTemplates} quality template${n.qualityTemplates === 1 ? "" : "s"}` : "",
    ].filter(Boolean);
    if (uses.length) throw new HttpError(`${c.name} is used by ${uses.join(", ")} — deactivate it instead of deleting it`, 409);
    await tx.itemCategory.delete({ where: { id } });
    await audit(user.email, "DELETE", "ItemCategory", id, tx, { userId: user.id, details: { name: c.name, parentId: c.parentId } });
  });
  return ok({ id, deleted: true });
}
