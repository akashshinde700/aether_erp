/**
 * Round 6 · item category tree (group › category › sub-category). Pure and client-safe: the
 * category master page, the item form's picker, the item list filter and the API guards share it.
 *
 * Rows are ItemCategory { id, name, parentId, isActive }. A row whose parent is missing (deleted
 * parent, legacy data) is treated as a root, and a parent chain that loops (impossible through the
 * API, possible in hand-edited data) is cut where it repeats, so every helper always terminates.
 */

/** Deepest level of the tree: 1 = group, 2 = category, 3 = sub-category. */
export const CATEGORY_MAX_DEPTH = 3;
export const CATEGORY_LEVEL_LABELS = ["Group", "Category", "Sub-category"] as const;
export const CATEGORY_PATH_SEPARATOR = " › ";

export type CategoryRow = { id: number; name: string; parentId: number | null; isActive: boolean };

export type CategoryNode = CategoryRow & {
  /** 1 for a root (group), 2 for its children, 3 for grandchildren. */
  depth: number;
  /** "Group › Category › Sub-category". */
  path: string;
  /** Ancestor ids, root first (excludes the node itself). */
  ancestors: number[];
  /** Height of the subtree below the node: 0 for a leaf. */
  height: number;
};

/** Ancestor chain of `id` (root first, the node itself excluded), cut at a loop. */
function chainOf(id: number, byId: Map<number, CategoryRow>): number[] {
  const seen = new Set<number>([id]);
  const out: number[] = [];
  let cur = byId.get(id)?.parentId ?? null;
  while (cur !== null && byId.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    out.unshift(cur);
    cur = byId.get(cur)?.parentId ?? null;
  }
  return out;
}

/**
 * Every category with its depth, full path, ancestors and subtree height, in tree order
 * (parents before children, siblings by name).
 */
export function categoryTree(rows: readonly CategoryRow[]): CategoryNode[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const children = new Map<number | null, CategoryRow[]>();
  const nodes = new Map<number, CategoryNode>();
  for (const r of rows) {
    const ancestors = chainOf(r.id, byId);
    const parentKey = ancestors.length ? ancestors[ancestors.length - 1] : null;
    const list = children.get(parentKey) ?? [];
    list.push(r);
    children.set(parentKey, list);
    const path = [...ancestors.map((a) => byId.get(a)!.name), r.name].join(CATEGORY_PATH_SEPARATOR);
    nodes.set(r.id, { ...r, depth: ancestors.length + 1, path, ancestors, height: 0 });
  }
  for (const n of nodes.values()) {
    n.ancestors.forEach((a, i) => {
      const anc = nodes.get(a)!;
      anc.height = Math.max(anc.height, n.ancestors.length - i);
    });
  }
  const out: CategoryNode[] = [];
  const walk = (parent: number | null) => {
    const list = [...(children.get(parent) ?? [])].sort((a, b) => a.name.localeCompare(b.name, "en-IN", { sensitivity: "base", numeric: true }));
    for (const r of list) {
      out.push(nodes.get(r.id)!);
      walk(r.id);
    }
  };
  walk(null);
  return out;
}

/** The category and every category below it. */
export function descendantIds(rows: readonly CategoryRow[], id: number): Set<number> {
  const out = new Set<number>([id]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const r of rows) {
    if (r.id === id) continue;
    if (chainOf(r.id, byId).includes(id)) out.add(r.id);
  }
  return out;
}

/** Map id → full path ("Group › Category › Sub-category"). */
export function categoryPaths(rows: readonly CategoryRow[]): Map<number, string> {
  return new Map(categoryTree(rows).map((n) => [n.id, n.path]));
}

/**
 * Why `id` cannot sit under `parentId` (null when it can). `id` null = a new category. Checks: the
 * parent exists, is not the category itself or one of its descendants (no cycles), and the moved
 * subtree still fits in CATEGORY_MAX_DEPTH levels.
 */
export function placementProblem(rows: readonly CategoryRow[], id: number | null, parentId: number | null): string | null {
  if (parentId === null) return null;
  const tree = new Map(categoryTree(rows).map((n) => [n.id, n]));
  const parent = tree.get(parentId);
  if (!parent) return "The parent category was not found";
  if (id !== null && (parentId === id || parent.ancestors.includes(id))) {
    return "A category cannot be placed under itself or one of its own sub-categories";
  }
  const height = id !== null ? tree.get(id)?.height ?? 0 : 0;
  if (parent.depth + 1 + height > CATEGORY_MAX_DEPTH) {
    return height > 0
      ? `Moving it under ${parent.path} would make the tree deeper than ${CATEGORY_MAX_DEPTH} levels (group › category › sub-category)`
      : `${parent.path} is already a sub-category — the tree has at most ${CATEGORY_MAX_DEPTH} levels (group › category › sub-category)`;
  }
  return null;
}
