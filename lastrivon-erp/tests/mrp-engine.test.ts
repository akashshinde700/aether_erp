import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addDaysIso, canRunTransition, computeMrp, isIsoDay, isRunActionable, lotSize, lowLevelCodes, parsePegging,
  parseWarehouseIds, splitRunNotes, MRP_WARNINGS_MARKER,
  type MrpEngineBom, type MrpEngineInput, type MrpEngineItem, type MrpPlannedLine,
} from "../src/lib/mrp";

const RUN = "2026-12-24";

function item(id: number, code: string, extra: Partial<MrpEngineItem> = {}): MrpEngineItem {
  return {
    id, code, name: code, type: "RAW_MATERIAL", isActive: true, minStock: 0, maxStock: null, reorderQty: null,
    leadTimeDays: null, purchaseRate: null, standardCost: null, preferredVendorId: null, ...extra,
  };
}

function bom(id: number, itemId: number, lines: [number, number, number?][], bomType: "MANUFACTURE" | "KIT" = "MANUFACTURE"): MrpEngineBom {
  return {
    id, code: `BOM-${id}`, itemId, bomType,
    lines: lines.map(([compId, qty, scrap]) => ({ itemId: compId, qtyPerUnit: qty, scrapPct: scrap ?? 0, vendorId: null, rate: null })),
  };
}

function input(over: Partial<MrpEngineInput>): MrpEngineInput {
  return {
    runDate: RUN,
    horizonDays: 30,
    options: { includeMinStock: true, includeOpenPOs: true, includeRequisitions: true, includeWip: true },
    items: [],
    boms: [],
    onHand: new Map(),
    supplies: [],
    demands: [],
    ...over,
  };
}

const lineOf = (lines: MrpPlannedLine[], itemId: number) => {
  const found = lines.filter((l) => l.itemId === itemId);
  assert.equal(found.length, 1, `exactly one line for item ${itemId}`);
  return found[0];
};

// FG (make) = 2 x SUB + 1 x RM (10% scrap); SUB (make) = 3 x RM; RM is bought.
const FG = 1, SUB = 2, RM = 3, BOLT = 4, KIT = 5, PAINT = 6, SVC = 7;
const baseItems = () => [
  item(FG, "FG-PUMP", { type: "FINISHED", leadTimeDays: 2, standardCost: 900 }),
  item(SUB, "SUB-HOUSING", { type: "SEMI_FINISHED", leadTimeDays: 3 }),
  item(RM, "RM-BAR", { leadTimeDays: 5, purchaseRate: 40 }),
  item(BOLT, "HW-BOLT", { purchaseRate: 2 }),
  item(KIT, "KIT-BOLTS", { type: "FINISHED" }),
  item(PAINT, "CON-PAINT", { type: "CONSUMABLE", purchaseRate: 300 }),
  item(SVC, "SVC-COATING", { type: "SERVICE" }),
];
const baseBoms = () => [bom(11, FG, [[SUB, 2], [RM, 1, 10]]), bom(12, SUB, [[RM, 3]]), bom(13, KIT, [[BOLT, 4]], "KIT")];

test("multi-level BOM: low-level coding nets a shared component once, at its deepest level, with scrap", () => {
  const res = computeMrp(input({
    items: baseItems(),
    boms: baseBoms(),
    demands: [{ itemId: FG, qty: 10, date: "2027-01-10", source: "SALES_ORDER", ref: "SO-26-00001 line 1", salesOrderId: 1, salesOrderLineId: 1, partyId: 9 }],
  }));
  const fg = lineOf(res.lines, FG);
  const sub = lineOf(res.lines, SUB);
  const rm = lineOf(res.lines, RM);
  assert.equal(fg.level, 0);
  assert.equal(sub.level, 1);
  assert.equal(rm.level, 2, "RM appears under FG (level 1) and SUB (level 2): planned at level 2");
  assert.deepEqual([fg.action, sub.action, rm.action], ["MAKE", "MAKE", "PURCHASE"]);
  assert.equal(fg.bomId, 11);
  assert.equal(fg.plannedQty, 10);
  assert.equal(sub.grossRequirement, 20);
  // 10 x 1 x 1.10 (scrap) + 20 x 3 = 11 + 60
  assert.equal(rm.grossRequirement, 71);
  assert.equal(rm.plannedQty, 71);
  assert.deepEqual(rm.pegging.map((p) => [p.source, p.ref, p.qty]).sort(), [["PARENT", "FG-PUMP (BOM-11)", 11], ["PARENT", "SUB-HOUSING (BOM-12)", 60]]);
  assert.deepEqual(rm.pegging[0].via, ["SO-26-00001 line 1"], "component pegging traces back to the sales order");
  assert.equal(fg.pegging[0].ref, "SO-26-00001 line 1");
  assert.equal(fg.pegging[0].partyId, 9);
  assert.deepEqual(res.lines.map((l) => l.level), [0, 1, 2], "lines are ordered by level");

  // dates: FG needed 2027-01-10, 2-day lead time -> order 01-08; SUB needed then (lead 3) -> 01-05;
  // RM needed at the earliest parent order date (SUB 01-05) -> order 2026-12-31 (5 days).
  assert.equal(fg.orderDate, "2027-01-08");
  assert.equal(sub.requiredDate, "2027-01-08");
  assert.equal(sub.orderDate, "2027-01-05");
  assert.equal(rm.requiredDate, "2027-01-05");
  assert.equal(rm.orderDate, "2026-12-31");
  assert.equal(res.lines.some((l) => l.isLate), false);

  assert.equal(res.counts.purchaseCount, 1);
  assert.equal(res.counts.makeCount, 2);
  assert.equal(res.counts.lineCount, 3);
  assert.equal(res.counts.purchaseValue, 71 * 40);
  assert.equal(res.demands.length, 1);
  assert.equal(res.demands[0].source, "SALES_ORDER");
});

test("low-level codes skip a link that closes a BOM cycle", () => {
  const boms = new Map([[1, { lines: [{ itemId: 2, qtyPerUnit: 1, scrapPct: 0, vendorId: null, rate: null }] }], [2, { lines: [{ itemId: 1, qtyPerUnit: 1, scrapPct: 0, vendorId: null, rate: null }] }]]);
  const llc = lowLevelCodes([1], boms);
  assert.equal(llc.levels.get(1), 0);
  assert.equal(llc.levels.get(2), 1);
  assert.ok(llc.blocked.has("2>1"));
  assert.match(llc.warnings[0], /cycle/i);

  const res = computeMrp(input({
    items: [item(1, "A", { type: "FINISHED" }), item(2, "B", { type: "SEMI_FINISHED" })],
    boms: [bom(1, 1, [[2, 1]]), bom(2, 2, [[1, 1]])],
    demands: [{ itemId: 1, qty: 3, date: RUN, source: "MANUAL", ref: "Manual line 1" }],
  }));
  assert.equal(res.lines.length, 2, "planning terminates");
  assert.ok(res.warnings.some((w) => /cycle/i.test(w)));
});

test("netting: stock, open POs, unordered requisitions and WIP each reduce the requirement (and can be switched off)", () => {
  const items = [item(1, "RM-PLATE", { purchaseRate: 10 }), item(2, "FG-BRACKET", { type: "FINISHED" })];
  const boms = [bom(21, 2, [[1, 1]])];
  const run = (opts: Partial<MrpEngineInput["options"]>) => computeMrp(input({
    items,
    boms,
    options: { includeMinStock: true, includeOpenPOs: true, includeRequisitions: true, includeWip: true, ...opts },
    onHand: new Map([[1, 20], [2, 1]]),
    supplies: [
      { kind: "PO", itemId: 1, qty: 15, date: "2027-01-02", ref: "PO-26-00004" },
      { kind: "REQUISITION", itemId: 1, qty: 10, date: null, ref: "REQ-26-00002" },
      { kind: "WIP", itemId: 2, qty: 4, date: null, ref: "JC-26-00008" },
    ],
    demands: [
      { itemId: 1, qty: 100, date: "2027-01-05", source: "MANUAL", ref: "Manual line 1" },
      { itemId: 2, qty: 10, date: "2027-01-05", source: "SALES_ORDER", ref: "SO-26-00002 line 1" },
    ],
  }));
  const all = run({});
  const plate = lineOf(all.lines, 1);
  const bracket = lineOf(all.lines, 2);
  assert.equal(bracket.grossRequirement, 10);
  assert.equal(bracket.onHand, 1);
  assert.equal(bracket.wipQty, 4);
  assert.equal(bracket.netRequirement, 5);
  assert.equal(bracket.plannedQty, 5);
  // plate: 100 independent + 5 from the bracket order
  assert.equal(plate.grossRequirement, 105);
  assert.equal(plate.poQty, 15);
  assert.equal(plate.requisitionQty, 10);
  assert.equal(plate.scheduledReceipts, 25);
  assert.equal(plate.netRequirement, 105 - 20 - 25);
  assert.equal(plate.plannedQty, 60);

  const noPo = lineOf(run({ includeOpenPOs: false }).lines, 1);
  assert.equal(noPo.poQty, 0);
  assert.equal(noPo.netRequirement, 75);
  const noReq = lineOf(run({ includeRequisitions: false }).lines, 1);
  assert.equal(noReq.requisitionQty, 0);
  assert.equal(noReq.netRequirement, 70);
  const noWip = run({ includeWip: false });
  assert.equal(lineOf(noWip.lines, 2).netRequirement, 9);
  assert.equal(lineOf(noWip.lines, 1).grossRequirement, 109);

  // fully covered: a line is still shown (gross > 0) with nothing to order
  const covered = computeMrp(input({ items, onHand: new Map([[1, 500]]), demands: [{ itemId: 1, qty: 100, date: RUN, source: "MANUAL", ref: "m" }] }));
  const c = lineOf(covered.lines, 1);
  assert.equal(c.netRequirement, 0);
  assert.equal(c.plannedQty, 0);
  assert.equal(c.isLate, false);
  assert.equal(covered.counts.purchaseCount, 0);
  assert.equal(covered.counts.shortageCount, 0);
  assert.equal(covered.counts.lineCount, 1);
});

test("WIP: open work orders pull their components, batch materials are committed demand", () => {
  const res = computeMrp(input({
    items: baseItems(),
    boms: baseBoms(),
    onHand: new Map([[RM, 50], [SUB, 0]]),
    supplies: [{ kind: "WIP", itemId: FG, qty: 5, date: null, ref: "JC-26-00010" }],
    wipOrders: [{ itemId: FG, qty: 5, date: "2026-12-20", ref: "JC-26-00010" }],
    wipMaterials: [{ itemId: RM, qty: 8, date: "2026-12-26", ref: "JC-26-00011 / PB-26-00004" }],
  }));
  const sub = lineOf(res.lines, SUB);
  assert.equal(sub.grossRequirement, 10, "5 open FG x 2 SUB");
  assert.equal(sub.requiredDate, RUN, "past WIP start dates are planned for the run date");
  assert.equal(sub.pegging[0].source, "WIP");
  const rm = lineOf(res.lines, RM);
  // FG remainder 5 x 1 x 1.1 = 5.5 + batch material 8 + SUB order 10 x 3 = 30
  assert.equal(rm.grossRequirement, 43.5);
  assert.equal(rm.netRequirement, 0);
  assert.equal(res.lines.some((l) => l.itemId === FG), false, "FG has no demand of its own");

  const off = computeMrp(input({
    items: baseItems(), boms: baseBoms(), options: { includeMinStock: true, includeOpenPOs: true, includeRequisitions: true, includeWip: false },
    wipOrders: [{ itemId: FG, qty: 5, date: RUN, ref: "JC" }], wipMaterials: [{ itemId: RM, qty: 8, date: RUN, ref: "PB" }],
  }));
  assert.equal(off.lines.length, 0, "WIP demand is ignored together with WIP supply");
});

test("min stock: safety stock, MIN_STOCK demand, top-up to max stock and reorder multiples", () => {
  const plan = (extra: Partial<MrpEngineItem>, includeMinStock = true, demandQty = 0) => computeMrp(input({
    items: [item(1, "RM-ROD", { minStock: 10, purchaseRate: 5, ...extra })],
    options: { includeMinStock, includeOpenPOs: true, includeRequisitions: true, includeWip: true },
    onHand: new Map([[1, 4]]),
    demands: demandQty ? [{ itemId: 1, qty: demandQty, date: "2027-01-02", source: "MANUAL", ref: "m" }] : [],
  }));
  const basic = plan({});
  const l = lineOf(basic.lines, 1);
  assert.equal(l.safetyStock, 10);
  assert.equal(l.grossRequirement, 0);
  assert.equal(l.netRequirement, 6);
  assert.equal(l.plannedQty, 6, "lot-for-lot restores the minimum");
  assert.equal(l.requiredDate, RUN);
  assert.equal(basic.demands.length, 1);
  assert.equal(basic.demands[0].source, "MIN_STOCK");
  assert.equal(basic.demands[0].qty, 6);
  assert.equal(l.pegging[0].source, "MIN_STOCK");

  assert.equal(lineOf(plan({ maxStock: 20 }).lines, 1).plannedQty, 16, "topped up to max stock 20");
  assert.equal(lineOf(plan({ reorderQty: 25 }).lines, 1).plannedQty, 25, "replenished by the reorder quantity");
  assert.equal(plan({}, false).lines.length, 0, "min-stock demand off: no safety stock, nothing to plan");

  // demand 30 + min 10 - stock 4 = 36 net; top-up (max 20 - min 10) => 46, ends at max stock
  const withDemand = lineOf(plan({ maxStock: 20 }, true, 30).lines, 1);
  assert.equal(withDemand.netRequirement, 36);
  assert.equal(withDemand.plannedQty, 46);
  assert.equal(4 + withDemand.plannedQty - 30, 20);
  // demand only, min stock off: no safety, plain lot-for-lot
  const plain = lineOf(plan({ maxStock: 20 }, false, 30).lines, 1);
  assert.equal(plain.safetyStock, 0);
  assert.equal(plain.plannedQty, 26);
});

test("min stock refill date: needed now when stock is under the minimum, else when demand takes stock below it", () => {
  const plan = (onHand: number, leadTimeDays: number, demands: [number, string][], supplies: MrpEngineInput["supplies"] = []) => computeMrp(input({
    items: [item(1, "RM-ROD", { minStock: 10, purchaseRate: 5, leadTimeDays })],
    onHand: new Map([[1, onHand]]),
    supplies,
    demands: demands.map(([qty, date], i) => ({ itemId: 1, qty, date, source: "MANUAL" as const, ref: `m${i + 1}` })),
  }));

  // 15 on hand (above the minimum of 10): the refill is due when the 30 are drawn on 01-10
  const above = plan(15, 5, [[30, "2027-01-10"]]);
  const a = lineOf(above.lines, 1);
  assert.equal(a.netRequirement, 25);
  assert.equal(a.requiredDate, "2027-01-10");
  assert.equal(a.orderDate, "2027-01-05");
  assert.equal(a.isLate, false);
  const aMin = above.demands.find((d) => d.source === "MIN_STOCK");
  assert.ok(aMin);
  assert.equal(aMin.qty, 10);
  assert.equal(aMin.requiredDate, "2027-01-10", "not the run date: stock is above the minimum until the demand is drawn");
  assert.match(aMin.remarks ?? "", /falls below the minimum of 10 on 2027-01-10/);
  assert.equal(a.pegging.find((p) => p.source === "MIN_STOCK")?.requiredDate, "2027-01-10");

  // 4 on hand (under the minimum): the refill is needed now, so the line is needed now and is late
  // with a 10-day lead time, even though the demand itself is only due on 01-10
  const below = plan(4, 10, [[30, "2027-01-10"]]);
  const b = lineOf(below.lines, 1);
  assert.equal(b.netRequirement, 36);
  assert.equal(b.requiredDate, RUN);
  assert.equal(b.orderDate, "2026-12-14");
  assert.equal(b.isLate, true);
  const bMin = below.demands.find((d) => d.source === "MIN_STOCK");
  assert.equal(bMin?.requiredDate, RUN);
  assert.match(bMin?.remarks ?? "", /Stock is below the minimum/);

  // 100 on hand, 50 drawn on 01-01 (50 left) and 50 on 01-10 (0 left): below the minimum from 01-10
  const later = plan(100, 0, [[50, "2027-01-01"], [50, "2027-01-10"]]);
  const c = lineOf(later.lines, 1);
  assert.equal(c.netRequirement, 10);
  assert.equal(c.requiredDate, "2027-01-01", "the line is still needed by its earliest demand");
  assert.equal(later.demands.find((d) => d.source === "MIN_STOCK")?.requiredDate, "2027-01-10");

  // receipts count in the projection: 12 on hand + PO 20; 12 drawn on 01-04 leaves 20, 15 drawn on 01-08 leaves 5
  const withPo = plan(12, 0, [[12, "2027-01-04"], [15, "2027-01-08"]], [{ kind: "PO", itemId: 1, qty: 20, date: "2027-01-02", ref: "PO-26-00011" }]);
  assert.equal(lineOf(withPo.lines, 1).netRequirement, 5);
  assert.equal(withPo.demands.find((d) => d.source === "MIN_STOCK")?.requiredDate, "2027-01-08");
});

test("expedite hints only when stock and timely supply do not cover the need", () => {
  const plan = (onHand: number, demand: number) => computeMrp(input({
    items: [item(1, "RM-A", { purchaseRate: 1 })],
    onHand: new Map([[1, onHand]]),
    supplies: [{ kind: "PO", itemId: 1, qty: 10, date: "2027-02-01", ref: "PO-26-00012" }],
    demands: [{ itemId: 1, qty: demand, date: "2027-01-02", source: "MANUAL", ref: "m" }],
  }));
  const covered = lineOf(plan(50, 20).lines, 1);
  assert.equal(covered.plannedQty, 0);
  assert.doesNotMatch(covered.remarks.join(" "), /expedite/, "stock covers the need: the late PO does not matter");
  const short = lineOf(plan(5, 12).lines, 1);
  assert.equal(short.netRequirement, 0, "single bucket: stock + PO cover the 12");
  assert.match(short.remarks.join(" "), /PO-26-00012 is due 2027-02-01, after the need date 2027-01-02 — expedite/, "but the PO arrives after the need date");
});

test("lot sizing: reorder multiples round up, MOQ is a floor for purchases only", () => {
  assert.deepEqual(lotSize(0, { reorderQty: 25 }).qty, 0);
  assert.equal(lotSize(7, {}).qty, 7);
  assert.equal(lotSize(7, { reorderQty: 25 }).qty, 25);
  assert.equal(lotSize(25, { reorderQty: 25 }).qty, 25);
  assert.equal(lotSize(25.01, { reorderQty: 25 }).qty, 50);
  assert.equal(lotSize(30, { reorderQty: 25 }).qty, 50);
  assert.equal(lotSize(7, { moq: 30 }).qty, 30);
  assert.equal(lotSize(40, { moq: 30 }).qty, 40);
  assert.equal(lotSize(7, { moq: 30, reorderQty: 25 }).qty, 50, "MOQ first, then a whole number of lots");
  assert.equal(lotSize(0.3, { reorderQty: 0.25 }).qty, 0.5);
  assert.match(lotSize(7, { moq: 30 }).notes.join(" "), /MOQ/);

  const items = [item(1, "RM-PURCHASED", { reorderQty: 25 }), item(2, "FG-MADE", { type: "FINISHED", reorderQty: 4 }), item(3, "RM-LEAF")];
  const res = computeMrp(input({
    items,
    boms: [bom(31, 2, [[3, 1]])],
    vendorTerms: new Map([[1, { vendorId: 77, leadTimeDays: null, moq: 30, rate: null }], [2, { vendorId: 78, leadTimeDays: null, moq: 100, rate: null }]]),
    demands: [
      { itemId: 1, qty: 7, date: RUN, source: "MANUAL", ref: "m1" },
      { itemId: 2, qty: 5, date: RUN, source: "MANUAL", ref: "m2" },
    ],
  }));
  assert.equal(lineOf(res.lines, 1).plannedQty, 50);
  assert.equal(lineOf(res.lines, 1).vendorId, 77);
  assert.equal(lineOf(res.lines, 2).plannedQty, 8, "MAKE: reorder multiple applies, vendor MOQ does not");
  assert.equal(lineOf(res.lines, 2).vendorId, null);
  assert.equal(lineOf(res.lines, 3).grossRequirement, 8, "components are exploded from the sized order");
});

test("lead time offsets the order date; late when it falls before the run date", () => {
  const plan = (leadTimeDays: number | null, vendorLead: number | null = null, date = "2027-01-10") => computeMrp(input({
    items: [item(1, "RM-X", { leadTimeDays, purchaseRate: 1 })],
    vendorTerms: vendorLead === null ? undefined : new Map([[1, { vendorId: 5, leadTimeDays: vendorLead, moq: null, rate: null }]]),
    demands: [{ itemId: 1, qty: 1, date, source: "MANUAL", ref: "m" }],
  }));
  const onTime = lineOf(plan(10).lines, 1);
  assert.equal(onTime.leadTimeDays, 10);
  assert.equal(onTime.orderDate, "2026-12-31");
  assert.equal(onTime.isLate, false);
  const exact = lineOf(plan(17).lines, 1);
  assert.equal(exact.orderDate, RUN);
  assert.equal(exact.isLate, false, "ordering today is on time");
  const late = plan(20);
  const lateLine = lineOf(late.lines, 1);
  assert.equal(lateLine.orderDate, "2026-12-21");
  assert.equal(lateLine.isLate, true);
  assert.equal(late.counts.lateCount, 1);
  assert.match(lateLine.remarks.join(" "), /late/);
  const vendor = lineOf(plan(20, 3).lines, 1);
  assert.equal(vendor.leadTimeDays, 3, "the vendor's lead time wins for purchases");
  assert.equal(vendor.isLate, false);
  const none = lineOf(plan(null).lines, 1);
  assert.equal(none.leadTimeDays, 0);
  assert.equal(none.orderDate, "2027-01-10");

  // overdue demand is planned for today
  const overdue = computeMrp(input({
    items: [item(1, "RM-X", { leadTimeDays: 2 })],
    demands: [{ itemId: 1, qty: 3, date: "2026-12-10", source: "SALES_ORDER", ref: "SO-26-00003 line 1" }],
  }));
  const od = lineOf(overdue.lines, 1);
  assert.equal(od.requiredDate, RUN);
  assert.equal(od.isLate, true);
  assert.equal(od.pegging[0].overdueSince, "2026-12-10");
  assert.match(overdue.demands[0].remarks ?? "", /before the run date/);
  assert.match(od.remarks.join(" "), /needed now/);
});

test("kits explode like MAKE but are flagged so they never become jobcards", () => {
  const res = computeMrp(input({
    items: baseItems(),
    boms: baseBoms(),
    onHand: new Map([[BOLT, 6]]),
    demands: [{ itemId: KIT, qty: 5, date: RUN, source: "SALES_ORDER", ref: "SO-26-00009 line 1" }],
  }));
  const kit = lineOf(res.lines, KIT);
  assert.equal(kit.action, "MAKE");
  assert.equal(kit.isKit, true);
  assert.match(kit.remarks.join(" "), /no jobcard/);
  const bolt = lineOf(res.lines, BOLT);
  assert.equal(bolt.grossRequirement, 20);
  assert.equal(bolt.plannedQty, 14);
  assert.equal(res.counts.kitCount, 1);
  assert.equal(res.counts.makeCount, 1);
});

test("forecasts are consumed by sales orders; horizon, service items and inactive items", () => {
  const res = computeMrp(input({
    items: [item(1, "FG-A", { purchaseRate: 1 }), item(2, "SVC", { type: "SERVICE" }), item(3, "OLD", { isActive: false })],
    demands: [
      { itemId: 1, qty: 60, date: "2026-12-28", source: "FORECAST", ref: "Forecast 2026-12-28" },
      { itemId: 1, qty: 40, date: "2027-01-05", source: "FORECAST", ref: "Forecast 2027-01-05" },
      { itemId: 1, qty: 70, date: "2026-12-30", source: "SALES_ORDER", ref: "SO-1 line 1" },
      { itemId: 1, qty: 5, date: "2027-03-01", source: "MANUAL", ref: "beyond horizon" },
      { itemId: 2, qty: 5, date: RUN, source: "MANUAL", ref: "service" },
      { itemId: 3, qty: 2, date: RUN, source: "MANUAL", ref: "inactive" },
    ],
  }));
  const a = lineOf(res.lines, 1);
  // forecast 100 total, SO 70 consumes 60 (first) + 10 (second): 70 SO + 30 forecast
  assert.equal(a.grossRequirement, 100);
  const fc = res.demands.filter((d) => d.source === "FORECAST");
  assert.deepEqual(fc.map((d) => d.qty), [30]);
  assert.match(fc[0].remarks ?? "", /consumed/);
  assert.ok(res.warnings.some((w) => /fully consumed/.test(w)));
  assert.ok(res.warnings.some((w) => /after the horizon/.test(w)));
  assert.ok(res.warnings.some((w) => /Service items/.test(w)));
  assert.equal(res.lines.some((l) => l.itemId === 2), false);
  const old = lineOf(res.lines, 3);
  assert.match(old.remarks.join(" "), /inactive/);
  assert.equal(res.horizonEnd, addDaysIso(RUN, 30));
});

test("rates, vendors and expedite hints", () => {
  const res = computeMrp(input({
    items: [item(1, "RM-A", { standardCost: 12, preferredVendorId: 40 }), item(2, "RM-B"), item(3, "FG", { type: "FINISHED" })],
    boms: [{ id: 51, code: "BOM-FG", itemId: 3, bomType: "MANUFACTURE", lines: [{ itemId: 2, qtyPerUnit: 2, scrapPct: 0, vendorId: 41, rate: 7.5 }] }],
    supplies: [{ kind: "PO", itemId: 1, qty: 1, date: "2027-02-01", ref: "PO-26-00009" }],
    demands: [
      { itemId: 1, qty: 10, date: "2027-01-02", source: "MANUAL", ref: "m1" },
      { itemId: 3, qty: 3, date: "2027-01-02", source: "MANUAL", ref: "m2" },
    ],
  }));
  const a = lineOf(res.lines, 1);
  assert.equal(a.rate, 12, "standard cost when there is no purchase rate");
  assert.equal(a.vendorId, 40);
  assert.match(a.remarks.join(" "), /PO-26-00009 is due 2027-02-01.*expedite/);
  const b = lineOf(res.lines, 2);
  assert.equal(b.rate, 7.5, "BOM line rate as the last fallback");
  assert.equal(b.vendorId, 41, "BOM line vendor as the last fallback");
  assert.equal(res.counts.purchaseValue, 9 * 12 + 6 * 7.5);
  const fg = lineOf(res.lines, 3);
  assert.equal(fg.vendorId, null);
});

test("status machine, pegging parser and stored notes", () => {
  assert.equal(canRunTransition("DRAFT", "COMPLETED"), true);
  assert.equal(canRunTransition("COMPLETED", "FIRMED"), true);
  assert.equal(canRunTransition("FIRMED", "CANCELLED"), true);
  assert.equal(canRunTransition("COMPLETED", "CANCELLED"), true);
  assert.equal(canRunTransition("CANCELLED", "COMPLETED"), false);
  assert.equal(canRunTransition("CANCELLED", "CANCELLED"), false);
  assert.equal(canRunTransition("FIRMED", "COMPLETED"), false);
  assert.equal(isRunActionable("COMPLETED"), true);
  assert.equal(isRunActionable("FIRMED"), true);
  assert.equal(isRunActionable("DRAFT"), false);
  assert.equal(isRunActionable("CANCELLED"), false);

  assert.deepEqual(parsePegging(null), []);
  assert.deepEqual(parsePegging("not json"), []);
  assert.deepEqual(parsePegging('{"a":1}'), []);
  const pegs = parsePegging(JSON.stringify([{ source: "SALES_ORDER", ref: "SO-1 line 1", qty: 3, requiredDate: RUN, salesOrderId: 4 }, { source: "EVIL", ref: "x" }, null]));
  assert.equal(pegs.length, 1);
  assert.equal(pegs[0].salesOrderId, 4);

  assert.deepEqual(parseWarehouseIds("[3,1,3]"), [3, 1]);
  assert.equal(parseWarehouseIds(null), null);
  assert.equal(parseWarehouseIds("[]"), null);
  assert.equal(parseWarehouseIds("oops"), null);

  const split = splitRunNotes(`Weekly plan\n\n${MRP_WARNINGS_MARKER}\nfirst\nsecond`);
  assert.equal(split.notes, "Weekly plan");
  assert.deepEqual(split.warnings, ["first", "second"]);
  assert.deepEqual(splitRunNotes("just notes"), { notes: "just notes", warnings: [] });

  assert.equal(isIsoDay("2026-02-30"), false);
  assert.equal(isIsoDay("2026-12-24"), true);
  assert.equal(addDaysIso("2026-12-24", 10), "2027-01-03");
  assert.throws(() => computeMrp(input({ runDate: "24/12/2026" })));
});
