/**
 * MRP — material requirements planning engine.
 *
 * Pure functions only: no database, no clock, no server imports, so the planner is unit
 * tested in isolation and the same helpers (status machine, pegging parser, labels) are
 * safe to import from client components. The server loader (src/server/api/mrp.ts)
 * gathers demand and supply, calls computeMrp() and stores the result as an immutable
 * MrpRun snapshot.
 *
 * Rules
 *  - Low-level coding: every item is netted ONCE, at the deepest BOM level it appears in,
 *    after all of its parents have been planned (an item used at several levels gets one line).
 *  - Per item: gross = independent demand (sales orders, forecasts, manual lines, open work
 *    in progress material needs) + dependent demand from parents' planned MAKE orders
 *    (required = qty x (1 + scrap% / 100), already converted to the stock unit).
 *  - projected available = on hand + scheduled receipts (open POs, unordered requisitions,
 *    WIP jobcards) - safety stock (item min stock when min-stock demand is on);
 *    net = max(0, gross - available).
 *  - Lot sizing: lot-for-lot; when the item is replenished to min stock and has a max stock
 *    the order tops the item up to max; a vendor MOQ (purchase only) is a floor; the result
 *    is then rounded up to a multiple of the reorder quantity.
 *  - Action: MAKE with an active MANUFACTURE BOM, MAKE (kit) with an active KIT BOM — kits
 *    explode like MAKE but never become jobcards — else PURCHASE.
 *  - Dates: required date = earliest demand date (past dates are planned for the run date);
 *    order date = required date - lead time; late when the order date is before the run date.
 *    A parent's components are needed on the parent's order date.
 *  - Reservations (round 3): an ACTIVE reservation held by demand of this plan (its sales order,
 *    work order, material requirement or project — the holder tags on the demand, carried down
 *    the BOM explosion) covers that demand, up to the demand's quantity; everything else that is
 *    reserved is netted out of on hand (reservedQty on the line).
 *  - Work in progress (round 3): material already issued to a work order's bay and not yet
 *    consumed or returned (wipIssued) is subtracted from that work order's material need — it
 *    has left the counted stores, so it must not be planned again.
 *  - Open material-requirement shortages that no work order of the plan covers are demand too.
 *  - BOM depth is capped at MRP_MAX_LEVELS levels below a demand item; cycles are skipped.
 */

export const MRP_DEFAULT_HORIZON_DAYS = 30;
export const MRP_MAX_HORIZON_DAYS = 365;
/** BOM levels exploded below a demand item (deeper structures are reported, not planned). */
export const MRP_MAX_LEVELS = 10;
/** Pegging entries kept per line; the rest are summarised in pegCount. */
export const MRP_PEG_LIMIT = 30;
/** Purchase lines per converted requisition: the requisition module edits and converts at most 100 lines. */
export const MRP_MAX_REQUISITION_LINES = 100;
const MAX_RELAXATIONS = 200_000;
const EPS = 1e-9;

export type MrpAction = "PURCHASE" | "MAKE";
export type MrpDemandSource = "SALES_ORDER" | "MIN_STOCK" | "FORECAST" | "MANUAL";
export type MrpPegSource = MrpDemandSource | "PARENT" | "WIP" | "REQUIREMENT";
export type MrpRunStatus = "DRAFT" | "COMPLETED" | "FIRMED" | "CANCELLED";
export type MrpLineStatus = "OPEN" | "CONVERTED" | "IGNORED";
export type MrpSupplyKind = "PO" | "REQUISITION" | "WIP";

export type MrpEngineItem = {
  id: number;
  code: string;
  name: string;
  /** ItemType; SERVICE items are never planned. */
  type: string;
  isActive: boolean;
  minStock: number;
  maxStock: number | null;
  reorderQty: number | null;
  leadTimeDays: number | null;
  purchaseRate: number | null;
  standardCost: number | null;
  preferredVendorId: number | null;
};

export type MrpEngineBomLine = {
  itemId: number;
  /** Component quantity per ONE parent unit, in the component's stock unit, before scrap. */
  qtyPerUnit: number;
  scrapPct: number;
  vendorId: number | null;
  rate: number | null;
};

export type MrpEngineBom = { id: number; code: string; itemId: number; bomType: "MANUFACTURE" | "KIT"; lines: MrpEngineBomLine[] };

export type MrpEngineSupply = { kind: MrpSupplyKind; itemId: number; qty: number; date: string | null; ref: string };

export type MrpEngineDemand = {
  itemId: number;
  qty: number;
  /** YYYY-MM-DD */
  date: string;
  source: "SALES_ORDER" | "FORECAST" | "MANUAL";
  ref: string;
  salesOrderId?: number | null;
  salesOrderLineId?: number | null;
  partyId?: number | null;
  remarks?: string | null;
  /** Reservation holders this demand belongs to ("SALES_ORDER:12", "PROJECT:3"): their reservations cover it. */
  holders?: string[];
};

/** Open work: a jobcard / batch remainder (exploded one level) or a batch material still to be consumed. */
export type MrpEngineWip = {
  itemId: number;
  qty: number;
  date: string;
  ref: string;
  /** Work order (jobcard) of the need: material already issued to it (wipIssued) is netted off first. */
  jobcardId?: number | null;
  /** BOM the work order was released with; exploded instead of the item's planning BOM. */
  bomId?: number | null;
  /** Reservation holders the need belongs to ("JOBCARD:4", "MATERIAL_REQUIREMENT:9", "PROJECT:3"). */
  holders?: string[];
};

/** An ACTIVE stock reservation of the counted stock (qty = open quantity, reserved − consumed). */
export type MrpEngineReservation = {
  itemId: number;
  qty: number;
  /** Holder key "REFTYPE:refId", matched against the holder tags of the plan's demand. */
  holder: string;
  /** Display label of the holder (SO-26-00012, JC-26-00004, PRJ-26-00002 …). */
  label: string;
  /** Held for the plan's whole scope (a project plan's own project hold): covers any of its demand. */
  anyDemand?: boolean;
};

export type MrpVendorTerms = { vendorId: number | null; leadTimeDays: number | null; moq: number | null; rate: number | null };

export type MrpOptions = {
  includeMinStock: boolean;
  includeOpenPOs: boolean;
  includeRequisitions: boolean;
  includeWip: boolean;
};

export type MrpEngineInput = {
  /** Run (business) date, YYYY-MM-DD. */
  runDate: string;
  horizonDays: number;
  options: MrpOptions;
  items: MrpEngineItem[];
  /** Active BOMs only. */
  boms: MrpEngineBom[];
  /** Stock on hand per item in the counted warehouses. */
  onHand: Map<number, number>;
  supplies: MrpEngineSupply[];
  demands: MrpEngineDemand[];
  /** Remaining quantity of open jobcards / batches not yet backed by batch materials (exploded one level). */
  wipOrders?: MrpEngineWip[];
  /** Materials allocated to open production batches and not yet consumed. */
  wipMaterials?: MrpEngineWip[];
  /** Purchase terms of the chosen vendor per item. */
  vendorTerms?: Map<number, MrpVendorTerms>;
  /** Extra notes per item (e.g. draft requisitions that are not counted). */
  itemNotes?: Map<number, string[]>;
  /**
   * ACTIVE reservations of the counted stock. Those held by the plan's own demand (holder tags)
   * cover it up to its quantity; the rest is netted out of on hand (MrpPlannedLine.reservedQty).
   */
  reservations?: MrpEngineReservation[];
  /** Material issued to the shop floor and not yet consumed or returned: jobcardId → itemId → qty. */
  wipIssued?: Map<number, Map<number, number>>;
  /** BOMs open work orders were released with (their WIP explosion only; never planned with). */
  wipBoms?: MrpEngineBom[];
  /** Open material-requirement shortages that no work order of the plan covers (always demand). */
  requirements?: MrpEngineWip[];
  /** Stock in held lots (quarantine, on hold, rejected, expired), already left out of onHand; noted on the line. */
  heldStock?: Map<number, number>;
};

export type MrpPeg = {
  source: MrpPegSource;
  ref: string;
  qty: number;
  requiredDate: string;
  itemId?: number;
  salesOrderId?: number | null;
  salesOrderLineId?: number | null;
  partyId?: number | null;
  /** Top-level demand refs that the parent order serves. */
  via?: string[];
  /** Original due date when it was before the run date. */
  overdueSince?: string;
};

export type MrpPlannedLine = {
  itemId: number;
  level: number;
  action: MrpAction;
  isKit: boolean;
  bomId: number | null;
  grossRequirement: number;
  /** Counted stock less what is reserved for other demand (reservedQty). */
  onHand: number;
  /** Stock reserved for demand outside this plan, netted out of onHand. */
  reservedQty: number;
  scheduledReceipts: number;
  poQty: number;
  requisitionQty: number;
  wipQty: number;
  safetyStock: number;
  netRequirement: number;
  plannedQty: number;
  rate: number | null;
  requiredDate: string;
  orderDate: string;
  leadTimeDays: number;
  isLate: boolean;
  vendorId: number | null;
  pegging: MrpPeg[];
  /** Total demand sources (pegging may be truncated to MRP_PEG_LIMIT). */
  pegCount: number;
  remarks: string[];
};

export type MrpDemandRow = {
  itemId: number;
  qty: number;
  requiredDate: string;
  source: MrpDemandSource;
  sourceRef: string;
  salesOrderId: number | null;
  salesOrderLineId: number | null;
  remarks: string | null;
};

export type MrpCounts = {
  demandCount: number;
  lineCount: number;
  purchaseCount: number;
  makeCount: number;
  kitCount: number;
  shortageCount: number;
  lateCount: number;
  purchaseValue: number;
};

export type MrpResult = {
  runDate: string;
  horizonEnd: string;
  demands: MrpDemandRow[];
  lines: MrpPlannedLine[];
  warnings: string[];
  counts: MrpCounts;
};

/* ───────── small numeric / date helpers ───────── */

export function mrpRound(n: number, dp = 3): number {
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** dp;
  return Math.round((n + Math.sign(n) * EPS) * f) / f;
}
const r3 = (n: number) => mrpRound(n, 3);
const r2 = (n: number) => mrpRound(n, 2);

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDay(v: unknown): v is string {
  if (typeof v !== "string" || !ISO_DAY.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00.000Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
}

/** Date-only value as YYYY-MM-DD (date-only documents are stored at UTC midnight). */
export function isoDayOf(d: Date | string): string {
  if (typeof d === "string") {
    if (isIsoDay(d)) return d;
    const parsed = new Date(d);
    return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString().slice(0, 10);
  }
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

export function addDaysIso(iso: string, days: number): string {
  const t = Date.parse(`${iso}T00:00:00.000Z`);
  return new Date(t + Math.trunc(days) * 86_400_000).toISOString().slice(0, 10);
}

export function daysBetweenIso(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000);
}

const minIso = (a: string, b: string) => (a <= b ? a : b);
const maxIso = (a: string, b: string) => (a >= b ? a : b);
const pos = (v: number | null | undefined) => (v !== null && v !== undefined && Number.isFinite(v) && v > EPS ? v : null);

/* ───────── lot sizing ───────── */

export type LotSizeRules = {
  /** Extra quantity that tops the item up from min stock to max stock. */
  topUp?: number | null;
  /** Vendor minimum order quantity (purchase only). */
  moq?: number | null;
  /** Order in multiples of this quantity. */
  reorderQty?: number | null;
};

/**
 * Planned order quantity for a net requirement: lot-for-lot, plus the top-up to max stock,
 * raised to the vendor MOQ, then rounded UP to a multiple of the reorder quantity.
 */
export function lotSize(net: number, rules: LotSizeRules = {}): { qty: number; notes: string[] } {
  const notes: string[] = [];
  if (!(net > EPS)) return { qty: 0, notes };
  let qty = net;
  const topUp = pos(rules.topUp);
  if (topUp) {
    qty += topUp;
    notes.push(`Topped up by ${fmtN(topUp)} to max stock`);
  }
  const moq = pos(rules.moq);
  if (moq && qty < moq - EPS) {
    qty = moq;
    notes.push(`Raised to the vendor MOQ of ${fmtN(moq)}`);
  }
  const multiple = pos(rules.reorderQty);
  if (multiple) {
    // Relative tolerance so 50.0000000001 / 25 stays 2 lots, while 25.01 / 25 becomes 2 lots.
    const rounded = Math.ceil(qty / multiple - 1e-7) * multiple;
    if (rounded > qty + EPS) notes.push(`Rounded up to a multiple of the reorder qty ${fmtN(multiple)}`);
    qty = Math.max(rounded, multiple);
  }
  return { qty: r3(qty), notes };
}

function fmtN(n: number): string {
  return String(r3(n));
}

/* ───────── low-level coding ───────── */

export type LowLevelCodes = {
  /** Deepest level each reachable item appears at (roots start at 0). */
  levels: Map<number, number>;
  /** Parent>child BOM links skipped because they close a cycle. */
  blocked: Set<string>;
  warnings: string[];
};

/**
 * Low-level codes through the active BOMs, starting from the demand roots. A link that
 * closes a cycle is reported and skipped; depth and traversal size are capped.
 */
export function lowLevelCodes(
  roots: Iterable<number>,
  bomByItem: Map<number, Pick<MrpEngineBom, "lines">>,
  labelOf: (itemId: number) => string = (id) => `#${id}`,
): LowLevelCodes {
  const levels = new Map<number, number>();
  const blocked = new Set<string>();
  const warnings: string[] = [];
  const onStack = new Set<number>();
  const stack: number[] = [];
  let relaxations = 0;
  let depthWarned = false;
  let sizeWarned = false;

  const visit = (itemId: number, depth: number) => {
    const prev = levels.get(itemId);
    if (prev !== undefined && prev >= depth) return;
    levels.set(itemId, depth);
    const bom = bomByItem.get(itemId);
    if (!bom) return;
    if (depth >= MRP_MAX_LEVELS) {
      if (!depthWarned) warnings.push(`BOM structure deeper than ${MRP_MAX_LEVELS} levels below ${labelOf(itemId)} was not exploded`);
      depthWarned = true;
      return;
    }
    onStack.add(itemId);
    stack.push(itemId);
    for (const line of bom.lines) {
      const edge = `${itemId}>${line.itemId}`;
      if (blocked.has(edge)) continue;
      if (onStack.has(line.itemId)) {
        blocked.add(edge);
        const from = stack.indexOf(line.itemId);
        const path = [...stack.slice(from), line.itemId].map(labelOf).join(" → ");
        warnings.push(`BOM cycle ${path}: the link ${labelOf(itemId)} → ${labelOf(line.itemId)} was skipped`);
        continue;
      }
      if (++relaxations > MAX_RELAXATIONS) {
        if (!sizeWarned) warnings.push("The BOM structure is too large to plan completely; some components were not exploded");
        sizeWarned = true;
        break;
      }
      visit(line.itemId, depth + 1);
    }
    stack.pop();
    onStack.delete(itemId);
  };

  for (const root of [...new Set(roots)].sort((a, b) => a - b)) visit(root, levels.get(root) ?? 0);
  return { levels, blocked, warnings };
}

/* ───────── engine ───────── */

/**
 * One piece of gross requirement. `holders` maps a reservation holder key to the part of `qty`
 * that belongs to it (direct demand: all of it; a parent's planned order: the share of the
 * parent's own holder demand that its reservations did not already cover).
 */
type Contribution = { qty: number; date: string; peg: MrpPeg; via: string[]; overdue: boolean; holders?: Map<string, number> };

const VIA_LIMIT = 5;

type ReservationSplit = {
  /** Reserved for demand outside the plan: netted out of on hand. */
  netted: number;
  /** Reserved for the plan's own demand: stays in on hand, capped by that demand. */
  own: number;
  /** Own reservation quantity allocated to each contribution (same order as the contributions). */
  ownAlloc: number[];
  otherText: string;
  ownText: string;
};

function holderText(m: Map<string, number>): string {
  const entries = [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const head = entries.slice(0, 3).map(([label, q]) => `${label} ${fmtN(q)}`);
  if (entries.length > 3) head.push(`${entries.length - 3} more`);
  return head.join(", ");
}

/**
 * Split an item's reservations into what covers the plan's own demand and what is held for
 * other demand. A reservation covers contributions tagged with its holder (any contribution when
 * it is held for the whole plan scope), earliest first, never more than a contribution's quantity
 * — two holders tagged on the same quantity cannot both cover it.
 *
 * The narrowest holders are placed first: a sales order's, work order's or requirement's own
 * reservation can cover only that demand, while an umbrella hold (the project's, tagged on every
 * demand of the project) can cover any of it. Placing the umbrella first could take the quantity
 * a narrower reservation needs and leave that one netted out as "other demand" (planned twice).
 */
function splitReservations(list: MrpEngineReservation[], contribs: Contribution[]): ReservationSplit {
  const ownAlloc = contribs.map(() => 0);
  if (!list.length) return { netted: 0, own: 0, ownAlloc, otherText: "", ownText: "" };
  const order = contribs.map((_, i) => i).sort((a, b) => (contribs[a].date < contribs[b].date ? -1 : contribs[a].date > contribs[b].date ? 1 : a - b));
  const cap = contribs.map((c) => c.qty);
  const used = contribs.map(() => new Map<string, number>());
  // Demand quantity each holder may cover; a hold for the whole plan scope may cover all of it.
  const tagged = new Map<string, number>();
  for (const c of contribs) for (const [h, q] of c.holders ?? []) tagged.set(h, (tagged.get(h) ?? 0) + q);
  const reach = (r: MrpEngineReservation) => (r.anyDemand ? Number.MAX_SAFE_INTEGER : tagged.get(r.holder) ?? 0);
  const sorted = [...list].sort((a, b) => reach(a) - reach(b) || a.holder.localeCompare(b.holder) || a.qty - b.qty);
  const other = new Map<string, number>();
  const own = new Map<string, number>();
  let netted = 0;
  let ownTotal = 0;
  for (const r of sorted) {
    let left = r.qty;
    for (const i of order) {
      if (left <= EPS) break;
      const c = contribs[i];
      const limit = r.anyDemand ? c.qty : c.holders?.get(r.holder) ?? 0;
      const u = used[i].get(r.holder) ?? 0;
      const take = Math.min(left, cap[i], limit - u);
      if (!(take > EPS)) continue;
      cap[i] -= take;
      used[i].set(r.holder, u + take);
      ownAlloc[i] += take;
      left -= take;
    }
    const covered = r.qty - left;
    if (covered > EPS) {
      ownTotal += covered;
      own.set(r.label, (own.get(r.label) ?? 0) + covered);
    }
    if (left > EPS) {
      netted += left;
      other.set(r.label, (other.get(r.label) ?? 0) + left);
    }
  }
  return { netted: r3(netted), own: r3(ownTotal), ownAlloc, otherText: holderText(other), ownText: holderText(own) };
}

/** Holder share of a parent's planned order: its holders' demand not covered by their reservations, capped at the order. */
function plannedHolderShare(contribs: Contribution[], ownAlloc: number[], plannedQty: number): Map<string, number> {
  const out = new Map<string, number>();
  contribs.forEach((c, i) => {
    if (!c.holders) return;
    const uncovered = Math.max(0, c.qty - (ownAlloc[i] ?? 0));
    if (uncovered <= EPS) return;
    for (const [h, q] of c.holders) out.set(h, (out.get(h) ?? 0) + Math.min(q, uncovered));
  });
  for (const [h, q] of out) out.set(h, Math.min(q, plannedQty));
  return out;
}

/** Plan purchases and production for the given demand and supply (see the file header for the rules). */
export function computeMrp(input: MrpEngineInput): MrpResult {
  if (!isIsoDay(input.runDate)) throw new Error("runDate must be a YYYY-MM-DD date");
  const runDate = input.runDate;
  const horizon = Math.min(MRP_MAX_HORIZON_DAYS, Math.max(1, Math.trunc(Number(input.horizonDays) || MRP_DEFAULT_HORIZON_DAYS)));
  const horizonEnd = addDaysIso(runDate, horizon);
  const opt = input.options;
  const warnings: string[] = [];

  const items = new Map(input.items.map((i) => [i.id, i]));
  const labelOf = (id: number) => items.get(id)?.code ?? `item #${id}`;

  // One active BOM per item; the newest wins when the master data has several.
  const bomByItem = new Map<number, MrpEngineBom>();
  for (const bom of [...input.boms].sort((a, b) => a.id - b.id)) {
    const prev = bomByItem.get(bom.itemId);
    if (prev) warnings.push(`${labelOf(bom.itemId)} has more than one active BOM (${prev.code}, ${bom.code}); ${bom.code} was used`);
    bomByItem.set(bom.itemId, bom);
  }
  // BOMs work orders were released with (their WIP explosion uses that BOM, not the planning one).
  const releasedBoms = new Map<number, MrpEngineBom>();
  for (const bom of [...input.boms, ...(input.wipBoms ?? [])]) releasedBoms.set(bom.id, bom);

  // Reservations per item. Only holder keys that hold something are tracked through the explosion.
  const resByItem = new Map<number, MrpEngineReservation[]>();
  for (const r of input.reservations ?? []) {
    const qty = r3(Number(r.qty));
    if (!(qty > EPS) || typeof r.holder !== "string" || !r.holder) continue;
    const list = resByItem.get(r.itemId);
    const row = { ...r, qty };
    if (list) list.push(row);
    else resByItem.set(r.itemId, [row]);
  }
  const holderKeys = new Set<string>();
  for (const list of resByItem.values()) for (const r of list) if (!r.anyDemand) holderKeys.add(r.holder);
  const tagHolders = (holders: string[] | undefined, qty: number): Map<string, number> | undefined => {
    if (!holders?.length || !holderKeys.size) return undefined;
    const m = new Map<string, number>();
    for (const h of holders) if (holderKeys.has(h)) m.set(h, qty);
    return m.size ? m : undefined;
  };

  const missing = new Set<number>();
  const service = new Set<number>();
  const usable = (itemId: number): boolean => {
    const it = items.get(itemId);
    if (!it) {
      missing.add(itemId);
      return false;
    }
    if (it.type === "SERVICE") {
      service.add(itemId);
      return false;
    }
    return true;
  };

  const contributions = new Map<number, Contribution[]>();
  const addContribution = (itemId: number, c: Contribution) => {
    const list = contributions.get(itemId);
    if (list) list.push(c);
    else contributions.set(itemId, [c]);
  };

  /* independent demand */
  type Norm = MrpEngineDemand & { origDate: string; consumed: number };
  const normalized: Norm[] = [];
  let beyondHorizon = 0;
  let badDates = 0;
  for (const d of input.demands) {
    if (!(Number(d.qty) > EPS) || !usable(d.itemId)) continue;
    if (!isIsoDay(d.date)) {
      badDates++;
      continue;
    }
    if (d.date > horizonEnd) {
      beyondHorizon++;
      continue;
    }
    normalized.push({ ...d, qty: r3(Number(d.qty)), date: maxIso(d.date, runDate), origDate: d.date, consumed: 0 });
  }

  // Forecast consumption: sales orders of the same item inside the horizon use up the
  // forecast first (earliest forecast first), so the expected demand is not counted twice.
  const soQty = new Map<number, number>();
  for (const d of normalized) if (d.source === "SALES_ORDER") soQty.set(d.itemId, (soQty.get(d.itemId) ?? 0) + d.qty);
  const forecasts = normalized
    .filter((d) => d.source === "FORECAST")
    .sort((a, b) => (a.origDate < b.origDate ? -1 : a.origDate > b.origDate ? 1 : 0));
  let fullyConsumed = 0;
  for (const f of forecasts) {
    const left = soQty.get(f.itemId) ?? 0;
    if (left <= EPS) continue;
    const used = Math.min(left, f.qty);
    f.consumed = r3(used);
    f.qty = r3(f.qty - used);
    soQty.set(f.itemId, left - used);
    if (f.qty <= EPS) fullyConsumed++;
  }

  const demandRows: MrpDemandRow[] = [];
  for (const d of normalized) {
    if (d.qty <= EPS) continue;
    const overdue = d.origDate < runDate;
    const notes: string[] = [];
    if (d.remarks) notes.push(d.remarks);
    if (overdue) notes.push(`Dated ${d.origDate}, before the run date — needed now (${runDate})`);
    if (d.consumed > EPS) notes.push(`${fmtN(d.consumed)} of the forecast consumed by sales orders`);
    demandRows.push({
      itemId: d.itemId,
      qty: d.qty,
      requiredDate: d.date,
      source: d.source,
      sourceRef: d.ref,
      salesOrderId: d.salesOrderId ?? null,
      salesOrderLineId: d.salesOrderLineId ?? null,
      remarks: notes.length ? notes.join("; ") : null,
    });
    addContribution(d.itemId, {
      qty: d.qty,
      date: d.date,
      overdue,
      via: [d.ref],
      peg: {
        source: d.source,
        ref: d.ref,
        qty: d.qty,
        requiredDate: d.date,
        salesOrderId: d.salesOrderId ?? null,
        salesOrderLineId: d.salesOrderLineId ?? null,
        partyId: d.partyId ?? null,
        ...(overdue ? { overdueSince: d.origDate } : {}),
      },
      holders: tagHolders(d.holders, d.qty),
    });
  }

  /* work in progress: materials still to be consumed by open jobcards / batches */
  // Material already on the work order's bay covers its need first (batch materials, then the
  // unbatched remainder): it left the counted stores and must not be planned twice.
  const floorLeft = new Map<number, Map<number, number>>();
  for (const [jobcardId, perItem] of input.wipIssued ?? []) {
    floorLeft.set(jobcardId, new Map([...perItem].map(([itemId, q]) => [itemId, Math.max(0, Number(q) || 0)])));
  }
  const floorUsed = new Map<number, number>();
  const offFloor = (jobcardId: number | null | undefined, itemId: number, need: number): number => {
    if (!jobcardId || !(need > EPS)) return need;
    const perItem = floorLeft.get(jobcardId);
    const have = perItem?.get(itemId) ?? 0;
    if (!perItem || !(have > EPS)) return need;
    const use = Math.min(have, need);
    perItem.set(itemId, have - use);
    floorUsed.set(itemId, (floorUsed.get(itemId) ?? 0) + use);
    return need - use;
  };
  if (opt.includeWip) {
    const addWip = (itemId: number, qty: number, rawDate: string, ref: string, holders?: string[]) => {
      if (!(qty > EPS) || !usable(itemId)) return;
      const date = isIsoDay(rawDate) ? maxIso(rawDate, runDate) : runDate;
      const q = r3(qty);
      addContribution(itemId, { qty: q, date, overdue: false, via: [ref], peg: { source: "WIP", ref, qty: q, requiredDate: date }, holders: tagHolders(holders, q) });
    };
    for (const w of input.wipMaterials ?? []) addWip(w.itemId, offFloor(w.jobcardId, w.itemId, Number(w.qty)), w.date, w.ref, w.holders);
    for (const w of input.wipOrders ?? []) {
      const released = w.bomId ? releasedBoms.get(w.bomId) : undefined;
      const bom = released && released.itemId === w.itemId ? released : bomByItem.get(w.itemId);
      if (!bom || !(Number(w.qty) > EPS)) continue;
      for (const line of bom.lines) {
        const need = Number(w.qty) * line.qtyPerUnit * (1 + clampScrap(line.scrapPct) / 100);
        addWip(line.itemId, offFloor(w.jobcardId, line.itemId, need), w.date, w.ref, w.holders);
      }
    }
  }

  /* open material-requirement shortages no work order of the plan covers */
  for (const rq of input.requirements ?? []) {
    const qty = Number(rq.qty);
    if (!(qty > EPS) || !usable(rq.itemId)) continue;
    const date = isIsoDay(rq.date) ? maxIso(rq.date, runDate) : runDate;
    const q = r3(qty);
    addContribution(rq.itemId, {
      qty: q,
      date,
      overdue: false,
      via: [rq.ref],
      peg: { source: "REQUIREMENT", ref: rq.ref, qty: q, requiredDate: date },
      holders: tagHolders(rq.holders, q),
    });
  }

  /* roots and low-level codes */
  const roots = new Set<number>(contributions.keys());
  if (opt.includeMinStock) {
    for (const it of input.items) if (it.isActive && it.type !== "SERVICE" && Number(it.minStock) > EPS) roots.add(it.id);
  }
  const llc = lowLevelCodes(roots, bomByItem, labelOf);
  warnings.push(...llc.warnings);

  const byLevel = new Map<number, number[]>();
  for (const [itemId, level] of llc.levels) {
    const list = byLevel.get(level);
    if (list) list.push(itemId);
    else byLevel.set(level, [itemId]);
  }
  const levelOrder = [...byLevel.keys()].sort((a, b) => a - b);

  /* supply */
  const supplyByItem = new Map<number, MrpEngineSupply[]>();
  for (const s of input.supplies) {
    if (!(Number(s.qty) > EPS)) continue;
    if (s.kind === "PO" && !opt.includeOpenPOs) continue;
    if (s.kind === "REQUISITION" && !opt.includeRequisitions) continue;
    if (s.kind === "WIP" && !opt.includeWip) continue;
    const list = supplyByItem.get(s.itemId);
    if (list) list.push(s);
    else supplyByItem.set(s.itemId, [s]);
  }

  // BOM-line vendor / rate of the first parent that pulled a component in (purchase fallback).
  const bomLineHints = new Map<number, { vendorId: number | null; rate: number | null }>();

  const processed = new Set<number>();
  const lines: MrpPlannedLine[] = [];
  const outOfOrder = new Set<number>();
  let negativeStock = 0;

  for (const level of levelOrder) {
    const ids = (byLevel.get(level) ?? []).slice().sort((a, b) => labelOf(a).localeCompare(labelOf(b)) || a - b);
    for (const itemId of ids) {
      processed.add(itemId);
      if (!usable(itemId)) continue;
      const it = items.get(itemId)!;
      const contribs = contributions.get(itemId) ?? [];
      const gross = r3(contribs.reduce((s, c) => s + c.qty, 0));

      const rawOnHand = Number(input.onHand.get(itemId) ?? 0) || 0;
      // Stock reserved for other demand is not available; the plan's own reservations cover its demand.
      const split = splitReservations(resByItem.get(itemId) ?? [], contribs);
      const reservedQty = split.netted;
      const onHand = r3(Math.max(0, rawOnHand - reservedQty));
      const supplies = supplyByItem.get(itemId) ?? [];
      const sumKind = (kind: MrpSupplyKind) => r3(supplies.filter((s) => s.kind === kind).reduce((s, x) => s + Number(x.qty), 0));
      const poQty = sumKind("PO");
      const requisitionQty = sumKind("REQUISITION");
      const wipQty = sumKind("WIP");
      const receipts = r3(poQty + requisitionQty + wipQty);
      const minStock = Math.max(0, Number(it.minStock) || 0);
      const safety = opt.includeMinStock && it.isActive ? r3(minStock) : 0;

      const preSafetyNet = r3(Math.max(0, gross - onHand - receipts));
      const net = r3(Math.max(0, gross + safety - onHand - receipts));
      if (gross <= EPS && net <= EPS) continue;

      const remarks: string[] = [];
      const pegs: MrpPeg[] = contribs.map((c) => c.peg);
      const earliestDemand = contribs.length ? contribs.map((c) => c.date).reduce(minIso) : runDate;
      const minStockPart = r3(net - preSafetyNet);
      // Stock already under the minimum needs the refill now; otherwise the refill is due on the demand
      // date that takes the projected stock (on hand + receipts, single bucket) below the minimum.
      let minStockDate = runDate;
      if (minStockPart > EPS && onHand >= minStock - EPS) {
        minStockDate = earliestDemand;
        let left = onHand + receipts;
        for (const c of [...contribs].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))) {
          left -= c.qty;
          if (left < minStock - EPS) {
            minStockDate = c.date;
            break;
          }
        }
      }
      if (minStockPart > EPS) {
        const ref = `Min stock ${fmtN(minStock)}`;
        demandRows.push({
          itemId,
          qty: minStockPart,
          requiredDate: minStockDate,
          source: "MIN_STOCK",
          sourceRef: ref,
          salesOrderId: null,
          salesOrderLineId: null,
          remarks: minStockDate === runDate
            ? `Stock is below the minimum of ${fmtN(minStock)}`
            : `Projected stock falls below the minimum of ${fmtN(minStock)} on ${minStockDate}`,
        });
        pegs.push({ source: "MIN_STOCK", ref, qty: minStockPart, requiredDate: minStockDate });
      }

      const bom = bomByItem.get(itemId) ?? null;
      const action: MrpAction = bom ? "MAKE" : "PURCHASE";
      const isKit = bom?.bomType === "KIT";
      const terms = action === "PURCHASE" ? input.vendorTerms?.get(itemId) : undefined;
      const hint = bomLineHints.get(itemId);

      const maxStock = pos(it.maxStock);
      const topUp = opt.includeMinStock && minStock > EPS && maxStock && maxStock > minStock && minStockPart > EPS ? r3(maxStock - minStock) : null;
      const sized = lotSize(net, {
        topUp,
        moq: action === "PURCHASE" ? terms?.moq ?? null : null,
        reorderQty: it.reorderQty,
      });
      const plannedQty = sized.qty;
      remarks.push(...sized.notes);

      // Earliest demand date, the min-stock refill included.
      const requiredDate = minStockPart > EPS ? minIso(earliestDemand, minStockDate) : earliestDemand;
      const leadTimeDays = Math.max(
        0,
        Math.trunc(action === "PURCHASE" ? terms?.leadTimeDays ?? it.leadTimeDays ?? 0 : it.leadTimeDays ?? 0),
      );
      const orderDate = addDaysIso(requiredDate, -leadTimeDays);
      const isLate = plannedQty > EPS && orderDate < runDate;

      let rate: number | null;
      let vendorId: number | null = null;
      if (action === "PURCHASE") {
        rate = pos(it.purchaseRate) ?? pos(it.standardCost) ?? pos(terms?.rate) ?? pos(hint?.rate) ?? null;
        vendorId = terms?.vendorId ?? it.preferredVendorId ?? hint?.vendorId ?? null;
      } else {
        rate = pos(it.standardCost);
      }

      if (rawOnHand < -EPS) {
        negativeStock++;
        remarks.push(`Stock balance is negative (${fmtN(rawOnHand)}); counted as zero`);
      }
      if (reservedQty > EPS) remarks.push(`${fmtN(reservedQty)} reserved for other demand (${split.otherText}) — netted out of on hand`);
      if (split.own > EPS) remarks.push(`${fmtN(split.own)} reserved for this demand (${split.ownText}) — counted as on hand`);
      const held = Number(input.heldStock?.get(itemId) ?? 0) || 0;
      if (held > EPS) remarks.push(`${fmtN(held)} in held lots (quarantine, on hold, rejected or expired) — not counted`);
      const onFloor = floorUsed.get(itemId) ?? 0;
      if (onFloor > EPS) remarks.push(`${fmtN(onFloor)} already issued to the shop floor for open work orders — not planned again`);
      if (!it.isActive) remarks.push("Item is inactive — activate it before ordering");
      if (isKit) remarks.push("Kit — assembled from its components; no jobcard is created");
      if (!bom && (it.type === "FINISHED" || it.type === "SEMI_FINISHED")) remarks.push("No active BOM — planned as a purchase");
      if (action === "PURCHASE" && plannedQty > EPS && !vendorId) remarks.push("No preferred vendor");
      if (action === "PURCHASE" && plannedQty > EPS && rate === null) remarks.push("No purchase rate — value not estimated");
      const overdueCount = contribs.filter((c) => c.overdue).length;
      if (overdueCount) remarks.push(`${overdueCount} demand line(s) dated before the run date — needed now`);
      if (plannedQty > EPS && isLate) remarks.push(`Order by ${orderDate} — ${daysBetweenIso(orderDate, runDate)} day(s) late against the ${leadTimeDays}-day lead time`);
      // Supply due after the need date only matters when the stock and the timely supply do not cover the need.
      const isLateSupply = (s: MrpEngineSupply) => Boolean(s.date && isIsoDay(s.date) && s.date > requiredDate);
      const timely = onHand + supplies.filter((s) => !isLateSupply(s)).reduce((sum, s) => sum + Number(s.qty), 0);
      const lateSupply = gross + safety > timely + EPS ? supplies.filter(isLateSupply).slice(0, 3) : [];
      for (const s of lateSupply) remarks.push(`${s.ref} is due ${s.date}, after the need date ${requiredDate} — expedite`);
      for (const note of input.itemNotes?.get(itemId) ?? []) remarks.push(note);

      const via = uniq(contribs.flatMap((c) => c.via)).slice(0, VIA_LIMIT);

      // Explode a planned MAKE (or kit) order into dependent demand for its components.
      if (bom && plannedQty > EPS) {
        const needDate = maxIso(orderDate, runDate);
        const share = holderKeys.size ? plannedHolderShare(contribs, split.ownAlloc, plannedQty) : null;
        for (const line of bom.lines) {
          if (llc.blocked.has(`${itemId}>${line.itemId}`)) continue;
          if (!usable(line.itemId)) continue;
          if (processed.has(line.itemId)) {
            outOfOrder.add(line.itemId);
            continue;
          }
          const factor = line.qtyPerUnit * (1 + clampScrap(line.scrapPct) / 100);
          const qty = r3(plannedQty * factor);
          if (qty <= EPS) continue;
          let holders: Map<string, number> | undefined;
          for (const [h, q] of share ?? []) {
            const hq = Math.min(qty, r3(q * factor));
            if (hq <= EPS) continue;
            holders ??= new Map();
            holders.set(h, hq);
          }
          addContribution(line.itemId, {
            qty,
            date: needDate,
            overdue: false,
            via,
            peg: { source: "PARENT", ref: `${it.code} (${bom.code})`, itemId, qty, requiredDate: needDate, via },
            holders,
          });
          if (!bomLineHints.has(line.itemId) && (line.vendorId || pos(line.rate))) {
            bomLineHints.set(line.itemId, { vendorId: line.vendorId ?? null, rate: pos(line.rate) });
          }
        }
      }

      lines.push({
        itemId,
        level,
        action,
        isKit,
        bomId: bom?.id ?? null,
        grossRequirement: gross,
        onHand,
        reservedQty,
        scheduledReceipts: receipts,
        poQty,
        requisitionQty,
        wipQty,
        safetyStock: safety,
        netRequirement: net,
        plannedQty,
        rate: rate === null ? null : mrpRound(rate, 4),
        requiredDate,
        orderDate,
        leadTimeDays,
        isLate,
        vendorId,
        pegging: pegs.slice(0, MRP_PEG_LIMIT),
        pegCount: pegs.length,
        remarks,
      });
    }
  }

  for (const id of contributions.keys()) {
    if (!processed.has(id) && usable(id)) outOfOrder.add(id);
  }
  if (outOfOrder.size) {
    warnings.push(`Not planned because the BOM structure could not be ordered: ${[...outOfOrder].map(labelOf).sort().join(", ")}`);
  }
  if (beyondHorizon) warnings.push(`${beyondHorizon} demand line(s) dated after the horizon end ${horizonEnd} were left out`);
  if (badDates) warnings.push(`${badDates} demand line(s) without a valid date were left out`);
  if (fullyConsumed) warnings.push(`${fullyConsumed} forecast line(s) fully consumed by sales orders`);
  if (service.size) warnings.push(`Service items are not planned: ${[...service].map(labelOf).sort().join(", ")}`);
  if (missing.size) warnings.push(`${missing.size} referenced item(s) were not found and were skipped`);
  if (negativeStock) warnings.push(`${negativeStock} item(s) have a negative stock balance — check the stock ledger`);

  const counts: MrpCounts = {
    demandCount: demandRows.length,
    lineCount: lines.length,
    purchaseCount: lines.filter((l) => l.action === "PURCHASE" && l.plannedQty > EPS).length,
    makeCount: lines.filter((l) => l.action === "MAKE" && l.plannedQty > EPS).length,
    kitCount: lines.filter((l) => l.isKit && l.plannedQty > EPS).length,
    shortageCount: lines.filter((l) => l.netRequirement > EPS).length,
    lateCount: lines.filter((l) => l.isLate).length,
    purchaseValue: r2(lines.filter((l) => l.action === "PURCHASE").reduce((s, l) => s + l.plannedQty * (l.rate ?? 0), 0)),
  };

  return { runDate, horizonEnd, demands: demandRows, lines, warnings, counts };
}

function clampScrap(v: number): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 100) : 0;
}

function uniq<T>(list: T[]): T[] {
  return [...new Set(list)];
}

/* ───────── status machines (server-enforced, shown in the UI) ───────── */

export const MRP_RUN_TRANSITIONS: Record<MrpRunStatus, MrpRunStatus[]> = {
  DRAFT: ["COMPLETED", "CANCELLED"],
  COMPLETED: ["FIRMED", "CANCELLED"],
  FIRMED: ["CANCELLED"],
  CANCELLED: [],
};

export function canRunTransition(from: string, to: MrpRunStatus): boolean {
  return (MRP_RUN_TRANSITIONS[from as MrpRunStatus] ?? []).includes(to);
}

/** Lines can be converted / ignored only on a calculated, live plan. */
export function isRunActionable(status: string): boolean {
  return status === "COMPLETED" || status === "FIRMED";
}

export const MRP_RUN_STEPS: { status: MrpRunStatus; label: string }[] = [
  { status: "DRAFT", label: "Draft" },
  { status: "COMPLETED", label: "Completed" },
  { status: "FIRMED", label: "Firmed" },
];

export const MRP_SOURCE_LABEL: Record<MrpPegSource, string> = {
  SALES_ORDER: "Sales order",
  MIN_STOCK: "Min stock",
  FORECAST: "Forecast",
  MANUAL: "Manual",
  PARENT: "Parent item",
  WIP: "Work in progress",
  REQUIREMENT: "Material requirement",
};

const PEG_SOURCES = new Set<string>(Object.keys(MRP_SOURCE_LABEL));

/** Parse a stored pegging JSON safely (unknown shapes are dropped). */
export function parsePegging(text: string | null | undefined): MrpPeg[] {
  if (!text) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: MrpPeg[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.source !== "string" || !PEG_SOURCES.has(e.source)) continue;
    const qty = Number(e.qty);
    out.push({
      source: e.source as MrpPegSource,
      ref: typeof e.ref === "string" ? e.ref : "",
      qty: Number.isFinite(qty) ? qty : 0,
      requiredDate: typeof e.requiredDate === "string" ? e.requiredDate : "",
      itemId: typeof e.itemId === "number" ? e.itemId : undefined,
      salesOrderId: typeof e.salesOrderId === "number" ? e.salesOrderId : null,
      salesOrderLineId: typeof e.salesOrderLineId === "number" ? e.salesOrderLineId : null,
      partyId: typeof e.partyId === "number" ? e.partyId : null,
      via: Array.isArray(e.via) ? e.via.filter((v): v is string => typeof v === "string").slice(0, VIA_LIMIT) : undefined,
      overdueSince: typeof e.overdueSince === "string" ? e.overdueSince : undefined,
    });
  }
  return out;
}

/** Warehouse id list stored on a run ("[1,3]"); null / invalid = all active stores. */
export function parseWarehouseIds(text: string | null | undefined): number[] | null {
  if (!text) return null;
  try {
    const raw: unknown = JSON.parse(text);
    if (!Array.isArray(raw)) return null;
    const ids = raw.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
    return ids.length ? [...new Set(ids)] : null;
  } catch {
    return null;
  }
}

/** Planner warnings are stored after this marker in MrpRun.notes. */
export const MRP_WARNINGS_MARKER = "--- Planner warnings ---";

export function splitRunNotes(notes: string | null | undefined): { notes: string; warnings: string[] } {
  const text = notes ?? "";
  const at = text.indexOf(MRP_WARNINGS_MARKER);
  if (at < 0) return { notes: text.trim(), warnings: [] };
  return {
    notes: text.slice(0, at).trim(),
    warnings: text
      .slice(at + MRP_WARNINGS_MARKER.length)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  };
}
