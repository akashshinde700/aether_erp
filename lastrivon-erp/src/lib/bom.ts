import { HttpError } from "./api";
import { prisma, type DbClient } from "./db";
import { atpSummary } from "./reservations";

/*
 * Round 3 (bomLifecycle): BOMs are partitioned by project. A STANDARD BOM has projectId null; a
 * PROJECT BOM belongs to one project. Each partition (finished item, project) has at most one ACTIVE
 * BOM. Sub-assemblies resolve inside the explosion context: a PROJECT root uses its own project's
 * active BOM for a component first and falls back to the standard one; a STANDARD root only ever uses
 * standard BOMs. With no project BOMs (every legacy database) the results are exactly the round-1/2
 * ones.
 */

/** Explosion context: the project of the root BOM (null = standard). */
type BomContext = number | null;

type PartitionedBom = { id: number; code: string; finishedItemId: number; projectId: number | null; isActive: boolean };

/** ACTIVE BOMs per partition: standard ones by item, project ones by "project:item". */
function indexActive<T extends PartitionedBom>(boms: readonly T[]): { standard: Map<number, T[]>; project: Map<string, T[]> } {
  const standard = new Map<number, T[]>();
  const project = new Map<string, T[]>();
  for (const b of boms) {
    if (!b.isActive) continue;
    if (b.projectId === null || b.projectId === undefined) {
      const list = standard.get(b.finishedItemId) ?? [];
      list.push(b);
      standard.set(b.finishedItemId, list);
    } else {
      const key = `${b.projectId}:${b.finishedItemId}`;
      const list = project.get(key) ?? [];
      list.push(b);
      project.set(key, list);
    }
  }
  return { standard, project };
}

/** The active sub-BOM candidates of a component in a context (project partition first). */
function subCandidates<T extends PartitionedBom>(index: ReturnType<typeof indexActive<T>>, itemId: number, context: BomContext): T[] {
  if (context !== null) {
    const own = index.project.get(`${context}:${itemId}`);
    if (own?.length) return own;
  }
  return index.standard.get(itemId) ?? [];
}

export type BomExplosionNode = {
  bomId: number;
  code: string;
  name: string;
  itemId: number;
  itemCode: string;
  itemName: string;
  qtyPerUnit: number;
  /** Quantity needed in the item's stock unit, including the BOM line's scrap allowance. */
  requiredQty: number;
  path: string;
  children: BomExplosionNode[];
  /** Process-loss allowance on the BOM line that brought this node in (0 for the root). */
  scrapPct?: number;
  /** requiredQty before the scrap allowance. */
  netQty?: number;
  /** Stock unit (UOM code) of the item, when it has one. */
  uom?: string | null;
};

export type BomLeafRequirement = {
  itemId: number;
  itemCode: string;
  itemName: string;
  /** Quantity to issue / consume, in the item's stock unit, including the line's scrap allowance. */
  qtyPlanned: number;
  bomItemId: number;
  bomPath: string;
  /** qtyPlanned before the scrap allowance. */
  qtyNet?: number;
  scrapPct?: number;
  uom?: string | null;
};

const round3 = (value: number) => Math.round((value + Number.EPSILON) * 1000) / 1000;
const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const round4 = (value: number) => Math.round((value + Number.EPSILON) * 10000) / 10000;

/** Scrap allowance as a fraction-safe percentage (0–100); anything else counts as 0. */
export function scrapOf(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 100) : 0;
}

type UomLine = { uomId: number | null; uom?: { code: string } | null };
type UomItem = { uomId: number | null; altUom: string | null; altFactor: unknown };

/**
 * Multiplier that turns a BOM line quantity (in the line's UOM) into the item's stock unit.
 * A line may be entered in the item's alternate unit (Item.altUom, where 1 stock unit =
 * altFactor alternate units); any other unit is treated as the stock unit.
 */
export function lineToStockFactor(line: UomLine, item: UomItem): number {
  if (!line.uomId || !item.uomId || line.uomId === item.uomId) return 1;
  const alt = item.altUom?.trim().toUpperCase();
  const factor = Number(item.altFactor ?? 0);
  if (alt && line.uom?.code?.trim().toUpperCase() === alt && Number.isFinite(factor) && factor > 0) return 1 / factor;
  return 1;
}

/**
 * Explode a BOM through every nested subassembly. Only leaf items are consumption
 * requirements; intermediate assemblies remain visible in the returned tree.
 * Each line adds its scrap allowance (required = qty × (1 + scrap% / 100)) and is converted
 * to the item's stock unit. A component is a subassembly only when it has an ACTIVE BOM;
 * an item whose BOMs are all inactive is consumed as a purchased / stocked material.
 * Sub-BOMs resolve in the root's partition: a PROJECT root prefers its project's active BOM for a
 * component, then the standard one; a STANDARD root uses standard BOMs only.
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
  // Project of the root BOM, set when the root loads (depth 0).
  let context: BomContext = null;
  const childSelect = { id: true, code: true } as const;
  async function activeChildBoms(itemId: number): Promise<{ id: number; code: string }[]> {
    if (context !== null) {
      const own = await db.bom.findMany({
        where: { finishedItemId: itemId, isActive: true, projectId: context },
        select: childSelect,
        orderBy: { id: "asc" },
        take: 2,
      });
      if (own.length) return own;
    }
    return db.bom.findMany({
      where: { finishedItemId: itemId, isActive: true, projectId: null },
      select: childSelect,
      orderBy: { id: "asc" },
      take: 2,
    });
  }

  async function walk(
    id: number,
    qty: number,
    ancestors: number[],
    path: string[],
    depth: number,
    qtyPerUnit: number,
    meta: { scrapPct: number; netQty: number },
  ): Promise<BomExplosionNode> {
    if (depth > 32) throw new HttpError("BOM nesting exceeds 32 levels; check the subassembly links", 422);
    if (ancestors.includes(id)) {
      throw new HttpError(`Circular BOM detected: ${[...path, `BOM #${id}`].join(" → ")}`, 422);
    }
    if (++visited > 5000) throw new HttpError("BOM explosion exceeds 5,000 nodes; split the BOM into smaller assemblies", 422);
    const bom = await db.bom.findUnique({
      where: { id },
      include: {
        finishedItem: { select: { id: true, code: true, name: true, uom: { select: { code: true } } } },
        items: {
          include: {
            item: { select: { id: true, code: true, name: true, uomId: true, altUom: true, altFactor: true, uom: { select: { code: true } } } },
            uom: { select: { code: true } },
          },
          orderBy: [{ sequence: "asc" }, { id: "asc" }],
        },
      },
    });
    if (!bom) throw new HttpError(`BOM #${id} not found`, 404);
    if (depth === 0) context = bom.projectId ?? null;
    const requiredQty = round3(qty);
    const currentPath = [...path, `${bom.finishedItem.code} (${bom.code})`];
    const children: BomExplosionNode[] = [];

    for (const line of bom.items) {
      const lineQty = Number(line.qty);
      if (!Number.isFinite(lineQty) || lineQty <= 0) throw new HttpError(`BOM ${bom.code} has an invalid quantity for ${line.item.code}`, 422);
      const scrapPct = scrapOf(line.scrapPct);
      const perUnit = lineQty * lineToStockFactor(line, line.item);
      const net = round3(perUnit * qty);
      const required = round3(perUnit * qty * (1 + scrapPct / 100));
      const childBoms = await activeChildBoms(line.itemId);
      if (childBoms.length > 1) {
        throw new HttpError(`Item ${line.item.code} has more than one active BOM (${childBoms.map((b) => b.code).join(", ")}); keep one active BOM per item`, 422);
      }
      if (childBoms.length === 1) {
        children.push(await walk(childBoms[0].id, required, [...ancestors, id], currentPath, depth + 1, lineQty, { scrapPct, netQty: net }));
      } else {
        const bomPath = [...currentPath, line.item.code].join(" → ");
        const uom = line.item.uom?.code ?? null;
        leaves.push({
          itemId: line.itemId,
          itemCode: line.item.code,
          itemName: line.item.name,
          qtyPlanned: required,
          bomItemId: line.id,
          bomPath,
          qtyNet: net,
          scrapPct,
          uom,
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
          scrapPct,
          netQty: net,
          uom,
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
      scrapPct: meta.scrapPct,
      netQty: round3(meta.netQty),
      uom: bom.finishedItem.uom?.code ?? null,
    };
  }

  const tree = await walk(bomId, quantity, [], [], 0, 1, { scrapPct: 0, netQty: quantity });
  if (!leaves.length) throw new HttpError(`BOM #${bomId} has no leaf materials to consume`, 422);
  return { tree, leaves };
}

/* ───────────────────────── structure checks ───────────────────────── */

/**
 * Would a BOM for `finishedItemId` with these component items create a cycle through the
 * other ACTIVE BOMs? Returns the offending item path (e.g. ["FG-A", "SUB-B", "FG-A"]) or null.
 * `excludeBomId` is the BOM being edited (its stored lines are replaced by `componentItemIds`).
 */
export async function findBomCycle(
  finishedItemId: number,
  componentItemIds: number[],
  db: DbClient = prisma,
  excludeBomId?: number,
): Promise<string[] | null> {
  const boms = await db.bom.findMany({
    where: { isActive: true, ...(excludeBomId ? { id: { not: excludeBomId } } : {}) },
    select: { finishedItemId: true, items: { select: { itemId: true } } },
  });
  const graph = new Map<number, Set<number>>();
  for (const b of boms) {
    const set = graph.get(b.finishedItemId) ?? new Set<number>();
    for (const line of b.items) set.add(line.itemId);
    graph.set(b.finishedItemId, set);
  }
  graph.set(finishedItemId, new Set(componentItemIds));

  const codes = new Map<number, string>();
  const done = new Set<number>();
  let found: number[] | null = null;
  let steps = 0;
  function dfs(itemId: number, stack: number[]): void {
    if (found || ++steps > 20000) return;
    const next = graph.get(itemId);
    if (!next) return;
    for (const child of next) {
      if (found) return;
      if (child === finishedItemId) { found = [...stack, child]; return; }
      if (stack.includes(child) || done.has(child)) continue;
      dfs(child, [...stack, child]);
      done.add(child);
    }
  }
  dfs(finishedItemId, [finishedItemId]);
  if (!found) return null;
  const ids: number[] = found;
  const items = await db.item.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, code: true } });
  for (const it of items) codes.set(it.id, it.code);
  return ids.map((id) => codes.get(id) ?? `#${id}`);
}

/* ───────────────────────── cost roll-up ───────────────────────── */

export type BomRateSource = "LINE" | "SUB_BOM" | "STANDARD" | "PURCHASE" | "NONE";

export type BomLineCost = {
  bomItemId: number;
  itemId: number;
  /** Component quantity per finished unit in the item's stock unit, before scrap. */
  qtyStock: number;
  /** Same, including the scrap allowance. */
  qtyWithScrap: number;
  /** Rate used: per line UOM when source is LINE, else per stock unit. */
  unitRate: number;
  rateSource: BomRateSource;
  /** Material cost of this line per ONE finished unit. */
  cost: number;
};

export type BomCost = { bomId: number; perUnit: number; lines: BomLineCost[]; missingRates: number; cyclic: boolean };

type CostBom = {
  id: number;
  code: string;
  finishedItemId: number;
  projectId: number | null;
  isActive: boolean;
  items: {
    id: number;
    itemId: number;
    qty: unknown;
    rate: unknown;
    scrapPct: unknown;
    uomId: number | null;
    uom: { code: string } | null;
    item: { uomId: number | null; altUom: string | null; altFactor: unknown; standardCost: unknown; purchaseRate: unknown };
  }[];
};

const positive = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * Material cost per finished unit for every BOM (one query, computed in memory).
 * Rate per line: the line's own rate → the component's active sub-BOM cost → item standard
 * cost → item purchase rate → 0 (counted in missingRates). Scrap allowance is costed too.
 * Each BOM is costed in its own partition: a PROJECT BOM's components use that project's active
 * sub-BOMs first, then the standard ones; a STANDARD BOM uses standard sub-BOMs only.
 */
export async function computeBomCosts(db: DbClient = prisma): Promise<Map<number, BomCost>> {
  const boms: CostBom[] = await db.bom.findMany({
    orderBy: { id: "asc" },
    select: {
      id: true, code: true, finishedItemId: true, projectId: true, isActive: true,
      items: {
        select: {
          id: true, itemId: true, qty: true, rate: true, scrapPct: true, uomId: true,
          uom: { select: { code: true } },
          item: { select: { uomId: true, altUom: true, altFactor: true, standardCost: true, purchaseRate: true } },
        },
        orderBy: [{ sequence: "asc" }, { id: "asc" }],
      },
    },
  });
  const byId = new Map(boms.map((b) => [b.id, b]));
  const index = indexActive(boms);

  // Memo per (context, BOM): a standard sub-BOM may cost differently inside a project.
  const memo = new Map<string, BomCost>();
  const visiting = new Set<string>();
  function cost(id: number, context: BomContext): BomCost {
    const key = `${context ?? "s"}:${id}`;
    const cached = memo.get(key);
    if (cached) return cached;
    const bom = byId.get(id)!;
    if (visiting.has(key)) return { bomId: id, perUnit: 0, lines: [], missingRates: 0, cyclic: true };
    visiting.add(key);
    let missing = 0;
    let cyclic = false;
    const lines: BomLineCost[] = bom.items.map((line) => {
      const qty = Number(line.qty) || 0;
      const scrap = scrapOf(line.scrapPct);
      const qtyStock = qty * lineToStockFactor(line, line.item);
      const own = positive(line.rate);
      let unitRate = 0;
      let rateSource: BomRateSource = "NONE";
      let lineCost = 0;
      if (own !== null) {
        unitRate = own;
        rateSource = "LINE";
        lineCost = qty * (1 + scrap / 100) * own;
      } else {
        const sub = subCandidates(index, line.itemId, context)[0]?.id;
        const subCost = sub && sub !== id ? cost(sub, context) : null;
        if (subCost?.cyclic) cyclic = true;
        if (subCost && subCost.perUnit > 0) { unitRate = subCost.perUnit; rateSource = "SUB_BOM"; }
        else if (positive(line.item.standardCost) !== null) { unitRate = Number(line.item.standardCost); rateSource = "STANDARD"; }
        else if (positive(line.item.purchaseRate) !== null) { unitRate = Number(line.item.purchaseRate); rateSource = "PURCHASE"; }
        else missing++;
        lineCost = qtyStock * (1 + scrap / 100) * unitRate;
      }
      return {
        bomItemId: line.id,
        itemId: line.itemId,
        qtyStock: round4(qtyStock),
        qtyWithScrap: round4(qtyStock * (1 + scrap / 100)),
        unitRate: round4(unitRate),
        rateSource,
        cost: round2(lineCost),
      };
    });
    visiting.delete(key);
    const result: BomCost = { bomId: id, perUnit: round2(lines.reduce((s, l) => s + l.cost, 0)), lines, missingRates: missing, cyclic };
    memo.set(key, result);
    return result;
  }
  const out = new Map<number, BomCost>();
  for (const b of boms) out.set(b.id, cost(b.id, b.projectId ?? null));
  return out;
}

/* ───────────────────────── availability ───────────────────────── */

export type ItemAvailability = {
  /** Stock across all warehouses. */
  onHand: number;
  /**
   * What on-hand stock is not free: at least the planned-not-consumed quantity of PLANNED /
   * IN_PROGRESS production batches; more when stock is promised by ACTIVE stock reservations, sits
   * in non-nettable or inactive stores (shop-floor WIP, QC hold, rejection) or in held lots — then
   * onHand − free.
   */
  reserved: number;
  /**
   * Free to use, shown as "Q-Avail" (never below zero): the smaller of onHand − batch plans and the
   * available-to-promise quantity of lib/reservations (stock in active nettable stores − held lots −
   * ACTIVE reservations). With no reservations, no lots on hold and no WIP / QC / rejection stock
   * this is exactly onHand − reserved, as before round 3.
   */
  free: number;
  /** Open purchase-order quantity not yet received (pending approval, approved, partially received). */
  onOrder: number;
  /** Quantity on requisitions awaiting approval or approved but not yet ordered. */
  requested: number;
};

const OPEN_BATCH = ["PLANNED", "IN_PROGRESS"] as const;
const OPEN_PO = ["PENDING_APPROVAL", "APPROVED", "PARTIALLY_RECEIVED"] as const;
const OPEN_REQ = ["PENDING_APPROVAL", "APPROVED"] as const;

/** Stock position per item for planning screens (BOM form Q-Avail, production planner). */
export async function itemAvailability(itemIds: number[], db: DbClient = prisma): Promise<Map<number, ItemAvailability>> {
  const ids = [...new Set(itemIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  const out = new Map<number, ItemAvailability>();
  for (const id of ids) out.set(id, { onHand: 0, reserved: 0, free: 0, onOrder: 0, requested: 0 });
  if (!ids.length) return out;
  const [ledger, reserved, poLines, reqLines] = await Promise.all([
    db.stockLedger.groupBy({ by: ["itemId"], where: { itemId: { in: ids } }, _sum: { qtyIn: true, qtyOut: true } }),
    db.productionMaterial.findMany({
      where: { itemId: { in: ids }, batch: { status: { in: [...OPEN_BATCH] } } },
      select: { itemId: true, qtyPlanned: true, qtyConsumed: true },
    }),
    db.purchaseOrderLine.findMany({
      where: { itemId: { in: ids }, po: { status: { in: [...OPEN_PO] } } },
      select: { itemId: true, qty: true, qtyReceived: true },
    }),
    db.purchaseRequisitionLine.findMany({
      where: { itemId: { in: ids }, requisition: { status: { in: [...OPEN_REQ] } } },
      select: { itemId: true, qty: true },
    }),
  ]);
  // Available to promise from the one ATP engine (lib/reservations, module A3), so the BOM screens
  // and the planner agree with what issue and dispatch accept: stock in ACTIVE nettable stores −
  // stock in held lots (quarantine, on hold, rejected, expired) − open ACTIVE reservations.
  // It runs its queries one after another (safe inside a transaction), hence not in the Promise.all.
  const atp = await atpSummary(ids, db);
  for (const row of ledger) {
    const a = out.get(row.itemId)!;
    a.onHand = round3(Number(row._sum.qtyIn ?? 0) - Number(row._sum.qtyOut ?? 0));
  }
  for (const m of reserved) {
    const a = out.get(m.itemId)!;
    a.reserved = round3(a.reserved + Math.max(0, Number(m.qtyPlanned) - Number(m.qtyConsumed)));
  }
  for (const l of poLines) {
    const a = out.get(l.itemId)!;
    a.onOrder = round3(a.onOrder + Math.max(0, Number(l.qty) - Number(l.qtyReceived)));
  }
  for (const l of reqLines) {
    const a = out.get(l.itemId)!;
    a.requested = round3(a.requested + Math.max(0, Number(l.qty)));
  }
  for (const [itemId, a] of out) {
    const batchFree = a.onHand - a.reserved;
    const promise = atp.get(itemId)?.atp ?? 0;
    a.free = round3(Math.max(0, Math.min(batchFree, promise)));
    // Keep "on hand − reserved = free" readable when ATP is the tighter figure.
    a.reserved = round3(Math.max(a.reserved, a.onHand - a.free));
  }
  return out;
}

/* ───────────────────────── production planner (MRP-lite) ───────────────────────── */

export type BomPlanRow = {
  level: number;
  path: string;
  bomItemId: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  /** MAKE = has an active sub-BOM (exploded for the net quantity); BUY = purchased / stocked. */
  action: "MAKE" | "BUY";
  scrapPct: number;
  /** Required in stock units, including scrap. */
  gross: number;
  /** Allocated from free stock (each item's free stock is shared across the whole plan). */
  fromStock: number;
  /** gross − fromStock: to produce (MAKE) or still to source (BUY). */
  net: number;
  onOrder: number;
  requested: number;
  /** BUY only: net − on order − already requested. */
  toBuy: number;
  vendorId: number | null;
  vendorName: string | null;
  /** Rate per stock unit used for the estimate. */
  rate: number;
  estCost: number;
  subBomId: number | null;
  subBomCode: string | null;
};

export type BomPlanBuy = {
  itemId: number;
  itemCode: string;
  itemName: string;
  uom: string | null;
  qty: number;
  vendorId: number | null;
  vendorName: string | null;
  rate: number;
  estCost: number;
};

export type BomPlan = {
  bomId: number;
  code: string;
  qty: number;
  stockIncluded: boolean;
  rows: BomPlanRow[];
  buy: BomPlanBuy[];
  make: { itemId: number; itemCode: string; itemName: string; uom: string | null; qty: number; bomId: number; bomCode: string }[];
  totals: { lines: number; shortLines: number; buyItems: number; estPurchaseCost: number; materialCost: number };
};

/**
 * What it takes to make `quantity` units: every BOM level is netted against free stock
 * (and, for purchased items, against open POs and requisitions); a subassembly is only
 * exploded for the part that is not already in stock. With includeStock = false the plan
 * shows gross requirements only (for roles that may not see stock).
 */
export async function planBom(
  bomId: number,
  quantity: number,
  options: { includeStock: boolean },
  db: DbClient = prisma,
): Promise<BomPlan> {
  if (!Number.isSafeInteger(bomId) || bomId <= 0) throw new HttpError("Select a valid BOM", 400);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1e9) throw new HttpError("Quantity to produce must be greater than zero", 422);
  const boms = await db.bom.findMany({
    where: { OR: [{ id: bomId }, { isActive: true }] },
    orderBy: { id: "asc" },
    select: {
      id: true, code: true, finishedItemId: true, projectId: true, isActive: true,
      items: {
        select: {
          id: true, itemId: true, qty: true, scrapPct: true, rate: true, uomId: true, vendorId: true,
          uom: { select: { code: true } },
          vendor: { select: { id: true, name: true } },
          item: {
            select: {
              id: true, code: true, name: true, uomId: true, altUom: true, altFactor: true, standardCost: true, purchaseRate: true,
              uom: { select: { code: true } },
              preferredVendor: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: [{ sequence: "asc" }, { id: "asc" }],
      },
    },
  });
  const root = boms.find((b) => b.id === bomId);
  if (!root) throw new HttpError("BOM not found", 404);
  const index = indexActive(boms);
  const context: BomContext = root.projectId ?? null;
  const costs = await computeBomCosts(db);

  const allItemIds = new Set<number>();
  for (const b of boms) for (const l of b.items) allItemIds.add(l.itemId);
  const avail = options.includeStock ? await itemAvailability([...allItemIds], db) : new Map<number, ItemAvailability>();
  const freeLeft = new Map<number, number>();
  const orderLeft = new Map<number, number>();
  const reqLeft = new Map<number, number>();
  for (const [id, a] of avail) { freeLeft.set(id, a.free); orderLeft.set(id, a.onOrder); reqLeft.set(id, a.requested); }

  const rows: BomPlanRow[] = [];
  let nodes = 0;
  function take(map: Map<number, number>, itemId: number, wanted: number): number {
    const left = map.get(itemId) ?? 0;
    const used = round3(Math.max(0, Math.min(left, wanted)));
    map.set(itemId, round3(left - used));
    return used;
  }
  function walk(bom: (typeof boms)[number], qty: number, level: number, path: string[], ancestors: number[]): void {
    if (level > 32) throw new HttpError("BOM nesting exceeds 32 levels; check the subassembly links", 422);
    for (const line of bom.items) {
      if (++nodes > 5000) throw new HttpError("BOM plan exceeds 5,000 lines; split the BOM into smaller assemblies", 422);
      const scrapPct = scrapOf(line.scrapPct);
      const perUnit = Number(line.qty) * lineToStockFactor(line, line.item);
      const gross = round3(perUnit * qty * (1 + scrapPct / 100));
      const fromStock = options.includeStock ? take(freeLeft, line.itemId, gross) : 0;
      const net = round3(gross - fromStock);
      const subs = subCandidates(index, line.itemId, context);
      if (subs.length > 1) {
        throw new HttpError(`Item ${line.item.code} has more than one active BOM (${subs.map((b) => b.code).join(", ")}); keep one active BOM per item`, 422);
      }
      const sub = subs[0];
      const vendor = line.vendor ?? line.item.preferredVendor ?? null;
      // Line rates of a standard sub-BOM inside a project plan come from its own (standard) costing.
      const lineCost = costs.get(bom.id)?.lines.find((l) => l.bomItemId === line.id);
      // Estimate per stock unit: a LINE rate is per line UOM, convert it back.
      const factor = lineToStockFactor(line, line.item);
      const rate = lineCost ? (lineCost.rateSource === "LINE" ? lineCost.unitRate / (factor || 1) : lineCost.unitRate) : 0;
      const rowPath = [...path, line.item.code].join(" → ");
      if (sub && !ancestors.includes(sub.id)) {
        rows.push({
          level, path: rowPath, bomItemId: line.id, itemId: line.itemId, itemCode: line.item.code, itemName: line.item.name,
          uom: line.item.uom?.code ?? null, action: "MAKE", scrapPct, gross, fromStock, net,
          onOrder: 0, requested: 0, toBuy: 0, vendorId: null, vendorName: null,
          rate: round4(rate), estCost: 0, subBomId: sub.id, subBomCode: sub.code,
        });
        if (net > 0) walk(sub, net, level + 1, [...path, line.item.code], [...ancestors, sub.id]);
      } else if (sub) {
        throw new HttpError(`Circular BOM detected at ${rowPath}`, 422);
      } else {
        const onOrder = options.includeStock ? take(orderLeft, line.itemId, net) : 0;
        const requested = options.includeStock ? take(reqLeft, line.itemId, round3(net - onOrder)) : 0;
        const toBuy = round3(Math.max(0, net - onOrder - requested));
        rows.push({
          level, path: rowPath, bomItemId: line.id, itemId: line.itemId, itemCode: line.item.code, itemName: line.item.name,
          uom: line.item.uom?.code ?? null, action: "BUY", scrapPct, gross, fromStock, net, onOrder, requested, toBuy,
          vendorId: vendor?.id ?? null, vendorName: vendor?.name ?? null,
          rate: round4(rate), estCost: round2(toBuy * rate), subBomId: null, subBomCode: null,
        });
      }
    }
  }
  walk(root, quantity, 1, [], [root.id]);

  const buyMap = new Map<number, BomPlanBuy>();
  for (const r of rows) {
    if (r.action !== "BUY" || r.toBuy <= 0) continue;
    const cur = buyMap.get(r.itemId);
    if (cur) {
      cur.qty = round3(cur.qty + r.toBuy);
      cur.estCost = round2(cur.estCost + r.estCost);
      if (!cur.vendorId && r.vendorId) { cur.vendorId = r.vendorId; cur.vendorName = r.vendorName; }
    } else {
      buyMap.set(r.itemId, {
        itemId: r.itemId, itemCode: r.itemCode, itemName: r.itemName, uom: r.uom, qty: r.toBuy,
        vendorId: r.vendorId, vendorName: r.vendorName, rate: r.rate, estCost: r.estCost,
      });
    }
  }
  const make = rows
    .filter((r) => r.action === "MAKE" && r.net > 0 && r.subBomId)
    .map((r) => ({ itemId: r.itemId, itemCode: r.itemCode, itemName: r.itemName, uom: r.uom, qty: r.net, bomId: r.subBomId!, bomCode: r.subBomCode! }));
  const buy = [...buyMap.values()];
  return {
    bomId: root.id,
    code: root.code,
    qty: quantity,
    stockIncluded: options.includeStock,
    rows,
    buy,
    make,
    totals: {
      lines: rows.length,
      shortLines: rows.filter((r) => r.action === "BUY" && r.net > 0).length,
      buyItems: buy.length,
      estPurchaseCost: round2(buy.reduce((s, b) => s + b.estCost, 0)),
      materialCost: round2((costs.get(root.id)?.perUnit ?? 0) * quantity),
    },
  };
}

/* ───────────────────────── lifecycle helpers (round 3) ───────────────────────── */

export type ActiveBomRef = {
  id: number;
  code: string;
  revision: number;
  status: string;
  kind: string;
  projectId: number | null;
};

/**
 * The ACTIVE BOM of an item in a partition: with `projectId`, that project's active BOM first and
 * then the standard one; without it, the standard one. `approvedOnly` skips BOMs that are not
 * APPROVED (use it under Company.requireBomApproval). Null when there is none.
 */
export async function activeBomFor(
  itemId: number,
  opts: { projectId?: number | null; approvedOnly?: boolean } = {},
  db: DbClient = prisma,
): Promise<ActiveBomRef | null> {
  const select = { id: true, code: true, revision: true, status: true, kind: true, projectId: true } as const;
  const status = opts.approvedOnly ? { status: "APPROVED" as const } : {};
  if (opts.projectId !== null && opts.projectId !== undefined) {
    const own = await db.bom.findFirst({ where: { finishedItemId: itemId, isActive: true, projectId: opts.projectId, ...status }, orderBy: { id: "asc" }, select });
    if (own) return own;
  }
  return db.bom.findFirst({ where: { finishedItemId: itemId, isActive: true, projectId: null, ...status }, orderBy: { id: "asc" }, select });
}

export type BomUnitCostSource = "FROZEN" | "ROLLUP";

export type BomUnitCost = {
  bomId: number;
  /** Material cost of ONE finished unit (₹, 2 decimals). */
  perUnit: number;
  /** FROZEN = Bom.standardCostPerUnit, frozen when the BOM was approved; ROLLUP = live computeBomCosts. */
  source: BomUnitCostSource;
  /** When the frozen cost was taken (Bom.approvedAt); null for a live roll-up. */
  frozenAt: Date | null;
  /** Lines of the live roll-up without any rate (0 when the frozen cost is used). */
  missingRates: number;
  /** The live roll-up hit a circular sub-BOM link. */
  cyclic: boolean;
};

/**
 * Standard material cost per finished unit of one BOM: the cost frozen at approval
 * (standardCostPerUnit, kept on APPROVED and SUPERSEDED BOMs) unless `live` is asked for, else the
 * live roll-up of computeBomCosts in the BOM's own partition. A frozen cost of 0 (every rate was
 * missing at approval) is no standard: the live roll-up is used, as lib/valuation does.
 * 404 when the BOM does not exist.
 */
export async function bomUnitCost(bomId: number, db: DbClient = prisma, opts: { live?: boolean } = {}): Promise<BomUnitCost> {
  const bom = await db.bom.findUnique({ where: { id: bomId }, select: { id: true, status: true, standardCostPerUnit: true, approvedAt: true } });
  if (!bom) throw new HttpError("BOM not found", 404);
  const frozen = bom.standardCostPerUnit === null || bom.standardCostPerUnit === undefined ? null : Number(bom.standardCostPerUnit);
  if (!opts.live && frozen !== null && Number.isFinite(frozen) && frozen > 0 && (bom.status === "APPROVED" || bom.status === "SUPERSEDED")) {
    return { bomId: bom.id, perUnit: round2(frozen), source: "FROZEN", frozenAt: bom.approvedAt ?? null, missingRates: 0, cyclic: false };
  }
  const cost = (await computeBomCosts(db)).get(bom.id);
  return {
    bomId: bom.id,
    perUnit: cost?.perUnit ?? 0,
    source: "ROLLUP",
    frozenAt: null,
    missingRates: cost?.missingRates ?? 0,
    cyclic: cost?.cyclic ?? false,
  };
}
