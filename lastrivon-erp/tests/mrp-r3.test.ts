import assert from "node:assert/strict";
import { after, it } from "node:test";
import type { SessionUser } from "../src/lib/auth";
import type { MrpEngineInput, MrpEngineItem } from "../src/lib/mrp";
import { setupPrismaTestDb, type TestDb } from "./helpers/prismaTestDb";

// The API modules bind the Prisma client of the first test database they see, so the two
// database tests below share one database (set up once, removed after the last test).
let shared: TestDb | null = null;
async function testDb(): Promise<TestDb> {
  shared ??= await setupPrismaTestDb();
  return shared;
}
after(async () => {
  await shared?.cleanup();
});

/**
 * Round 3 — planning upgrade (module C8): MRP netting with reservations, nettable stores and held
 * lots, floor stock of open work orders, material-requirement shortages, delivery-date demand,
 * project-scoped runs, the scope-aware stale-plan guard, conversions booked to the project, the
 * BOM level cap, and RFQ awards that claim requisition lines (requireIndentForPo, partial awards).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CallResult = { status: number; body: Json };
async function call(promise: Promise<Response | null>): Promise<CallResult> {
  try {
    const response = await promise;
    if (!response) return { status: 500, body: { error: "No response" } };
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const domain = error as { status?: number; message?: string };
    return { status: domain.status ?? 500, body: { error: domain.message ?? String(error) } };
  }
}
function ok(result: CallResult): Json {
  assert.ok(result.status >= 200 && result.status < 300, `Expected success, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body;
}
function rejected(result: CallResult, status: number, pattern?: RegExp): void {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.ok(result.body.error, "an error message is returned");
  if (pattern) assert.match(String(result.body.error), pattern);
}

const RUN = "2026-06-01";
const item = (id: number, code: string, type = "RAW_MATERIAL", extra: Partial<MrpEngineItem> = {}): MrpEngineItem => ({
  id, code, name: code, type, isActive: true, minStock: 0, maxStock: null, reorderQty: null, leadTimeDays: 0,
  purchaseRate: 10, standardCost: null, preferredVendorId: null, ...extra,
});
const base = (over: Partial<MrpEngineInput>): MrpEngineInput => ({
  runDate: RUN,
  horizonDays: 30,
  options: { includeMinStock: false, includeOpenPOs: true, includeRequisitions: true, includeWip: true },
  items: [],
  boms: [],
  onHand: new Map(),
  supplies: [],
  demands: [],
  ...over,
});

it("engine: reservations of the plan's own demand cover it (through the BOM); others are netted out; caps, scope holds, held lots", async () => {
  const { computeMrp, MRP_SOURCE_LABEL } = await import("../src/lib/mrp");
  const FG = 1, SUB = 2, RM = 3, SVC = 4;
  const input = base({
    items: [item(FG, "FG-PUMP", "FINISHED"), item(SUB, "SUB-CASING", "SEMI_FINISHED"), item(RM, "RM-BAR"), item(SVC, "SVC-COAT", "SERVICE")],
    boms: [
      { id: 10, code: "BOM-PUMP", itemId: FG, bomType: "MANUFACTURE", lines: [{ itemId: SUB, qtyPerUnit: 1, scrapPct: 0, vendorId: null, rate: null }, { itemId: SVC, qtyPerUnit: 1, scrapPct: 0, vendorId: null, rate: null }] },
      { id: 11, code: "BOM-CASING", itemId: SUB, bomType: "MANUFACTURE", lines: [{ itemId: RM, qtyPerUnit: 2, scrapPct: 0, vendorId: null, rate: null }] },
    ],
    onHand: new Map([[RM, 20]]),
    heldStock: new Map([[RM, 2]]),
    demands: [
      { itemId: FG, qty: 5, date: RUN, source: "SALES_ORDER", ref: "SO-A line 1", holders: ["SALES_ORDER:1", "PROJECT:7"] },
      { itemId: FG, qty: 3, date: RUN, source: "SALES_ORDER", ref: "SO-B line 1", holders: ["SALES_ORDER:2"] },
    ],
    reservations: [
      { itemId: RM, qty: 6, holder: "PROJECT:7", label: "PRJ-7" },
      { itemId: RM, qty: 2, holder: "SALES_ORDER:2", label: "SO-B" },
      { itemId: RM, qty: 5, holder: "MANUAL:3", label: "Manual hold #3" },
      { itemId: RM, qty: 4, holder: "SALES_ORDER:9", label: "SO-OTHER" },
    ],
  });
  const res = computeMrp(input);
  const line = (id: number) => res.lines.find((l) => l.itemId === id)!;
  assert.deepEqual([line(FG).grossRequirement, line(FG).plannedQty, line(SUB).plannedQty], [8, 8, 8]);
  const rm = line(RM);
  // Own: the project's 6 (its share of the explosion is 10) and SO-B's 2 (share 6). Others: 5 + 4.
  assert.deepEqual([rm.grossRequirement, rm.reservedQty, rm.onHand, rm.netRequirement, rm.plannedQty], [16, 9, 11, 5, 5]);
  assert.ok(rm.remarks.includes("9 reserved for other demand (Manual hold #3 5, SO-OTHER 4) — netted out of on hand"), rm.remarks.join(" | "));
  assert.ok(rm.remarks.includes("8 reserved for this demand (PRJ-7 6, SO-B 2) — counted as on hand"), rm.remarks.join(" | "));
  assert.ok(rm.remarks.includes("2 in held lots (quarantine, on hold, rejected or expired) — not counted"));
  assert.equal(res.lines.some((l) => l.itemId === SVC), false, "a service item gets no action");
  assert.ok(res.warnings.some((w) => /Service items are not planned: SVC-COAT/.test(w)));
  assert.equal(line(FG).reservedQty, 0);

  // A reservation covers at most its holder's demand: the rest of it is held for nobody in the plan.
  const over = computeMrp({ ...input, onHand: new Map([[RM, 40]]), reservations: [{ itemId: RM, qty: 15, holder: "PROJECT:7", label: "PRJ-7" }] });
  const rmOver = over.lines.find((l) => l.itemId === RM)!;
  assert.deepEqual([rmOver.reservedQty, rmOver.onHand, rmOver.netRequirement], [5, 35, 0], "10 of the 15 cover the project's share, 5 are netted");

  // Two holders on the same quantity cannot both cover it.
  const twice = computeMrp(base({
    items: [item(RM, "RM-BAR")],
    onHand: new Map([[RM, 10]]),
    demands: [{ itemId: RM, qty: 4, date: RUN, source: "SALES_ORDER", ref: "SO-A line 1", holders: ["SALES_ORDER:1", "PROJECT:7"] }],
    reservations: [{ itemId: RM, qty: 4, holder: "SALES_ORDER:1", label: "SO-A" }, { itemId: RM, qty: 4, holder: "PROJECT:7", label: "PRJ-7" }],
  }));
  assert.deepEqual([twice.lines[0].reservedQty, twice.lines[0].onHand], [4, 6]);

  // A project plan's own hold (anyDemand) covers any of its demand, up to that demand.
  const scoped = computeMrp(base({
    items: [item(RM, "RM-BAR")],
    onHand: new Map([[RM, 10]]),
    demands: [{ itemId: RM, qty: 4, date: RUN, source: "MANUAL", ref: "Manual line 1" }],
    reservations: [{ itemId: RM, qty: 10, holder: "PROJECT:7", label: "PRJ-7", anyDemand: true }],
  }));
  assert.deepEqual([scoped.lines[0].reservedQty, scoped.lines[0].onHand, scoped.lines[0].netRequirement], [6, 4, 0]);

  // Without reservations nothing changes: reservedQty 0 and on hand as counted.
  const plain = computeMrp({ ...input, reservations: undefined, heldStock: undefined });
  const rmPlain = plain.lines.find((l) => l.itemId === RM)!;
  assert.deepEqual([rmPlain.reservedQty, rmPlain.onHand, rmPlain.netRequirement], [0, 20, 0]);
  assert.equal(MRP_SOURCE_LABEL.REQUIREMENT, "Material requirement");
});

it("engine (review): a narrower reservation is placed before the project's umbrella hold, so neither is netted as other demand", async () => {
  const { computeMrp } = await import("../src/lib/mrp");
  const FG = 1, RM = 2;
  // The sales order (of project 7) needs RM first; the project's work order needs it later.
  const input = base({
    items: [item(FG, "FG-SKID", "FINISHED"), item(RM, "RM-PIPE")],
    boms: [{ id: 30, code: "BOM-SKID", itemId: FG, bomType: "MANUFACTURE", lines: [{ itemId: RM, qtyPerUnit: 2, scrapPct: 0, vendorId: null, rate: null }] }],
    onHand: new Map([[RM, 10]]),
    demands: [{ itemId: RM, qty: 4, date: "2026-06-05", source: "SALES_ORDER", ref: "SO-3 line 1", holders: ["SALES_ORDER:3", "PROJECT:7"] }],
    wipOrders: [{ itemId: FG, qty: 3, date: "2026-06-12", ref: "JC-5", jobcardId: 5, bomId: 30, holders: ["JOBCARD:5", "PROJECT:7"] }],
    reservations: [
      { itemId: RM, qty: 6, holder: "PROJECT:7", label: "PRJ-7" },
      { itemId: RM, qty: 4, holder: "SALES_ORDER:3", label: "SO-3" },
    ],
  });
  const rm = computeMrp(input).lines.find((l) => l.itemId === RM)!;
  // All 10 in stock are held for this plan's own demand: 4 for SO-3 and 6 for the project's work order.
  assert.deepEqual([rm.grossRequirement, rm.reservedQty, rm.onHand, rm.netRequirement, rm.plannedQty], [10, 0, 10, 0, 0], rm.remarks.join(" | "));
  assert.ok(rm.remarks.includes("10 reserved for this demand (PRJ-7 6, SO-3 4) — counted as on hand"), rm.remarks.join(" | "));

  // The same through a planned parent: the sales order is for the skid, its pipe is reserved for it.
  const viaBom = computeMrp({
    ...input,
    demands: [{ itemId: FG, qty: 2, date: "2026-06-05", source: "SALES_ORDER", ref: "SO-3 line 1", holders: ["SALES_ORDER:3", "PROJECT:7"] }],
    wipOrders: [{ itemId: FG, qty: 3, date: "2026-06-12", ref: "JC-5", jobcardId: 5, bomId: 30, holders: ["JOBCARD:5", "PROJECT:7"] }],
  });
  const rmViaBom = viaBom.lines.find((l) => l.itemId === RM)!;
  assert.deepEqual([rmViaBom.grossRequirement, rmViaBom.reservedQty, rmViaBom.netRequirement], [10, 0, 0], rmViaBom.remarks.join(" | "));

  // A reservation of demand outside the plan is still netted out whatever its holder sorts as.
  const outside = computeMrp({ ...input, reservations: [...input.reservations!, { itemId: RM, qty: 3, holder: "SALES_ORDER:99", label: "SO-99" }], onHand: new Map([[RM, 13]]) });
  const rmOutside = outside.lines.find((l) => l.itemId === RM)!;
  assert.deepEqual([rmOutside.reservedQty, rmOutside.onHand, rmOutside.netRequirement], [3, 10, 0]);
});

it("engine: floor stock of a work order nets its need, released BOM, MR shortages, BOM level cap", async () => {
  const { computeMrp, MRP_MAX_LEVELS, parsePegging } = await import("../src/lib/mrp");
  const FG = 1, RM1 = 2, RM2 = 3;
  const input = base({
    items: [item(FG, "FG-VALVE", "FINISHED"), item(RM1, "RM-ROD"), item(RM2, "RM-SHEET")],
    boms: [{ id: 20, code: "BOM-STD", itemId: FG, bomType: "MANUFACTURE", lines: [{ itemId: RM1, qtyPerUnit: 1, scrapPct: 0, vendorId: null, rate: null }] }],
    wipBoms: [{ id: 21, code: "BOM-ALT", itemId: FG, bomType: "MANUFACTURE", lines: [{ itemId: RM2, qtyPerUnit: 2, scrapPct: 0, vendorId: null, rate: null }] }],
    wipOrders: [{ itemId: FG, qty: 3, date: RUN, ref: "JC-1", jobcardId: 1, bomId: 21 }],
    wipMaterials: [{ itemId: RM1, qty: 4, date: RUN, ref: "JC-2 / PB-1", jobcardId: 2 }],
    wipIssued: new Map([[1, new Map([[RM2, 2.5]])], [2, new Map([[RM1, 1]])]]),
    requirements: [{ itemId: RM1, qty: 2, date: "2026-05-20", ref: "MR-1 shortage" }],
  });
  const res = computeMrp(input);
  const rm1 = res.lines.find((l) => l.itemId === RM1)!;
  const rm2 = res.lines.find((l) => l.itemId === RM2)!;
  // JC-1 was released with BOM-ALT: 3 × 2 = 6 sheets, 2.5 already on its bay.
  assert.equal(rm2.grossRequirement, 3.5);
  assert.ok(rm2.remarks.includes("2.5 already issued to the shop floor for open work orders — not planned again"), rm2.remarks.join(" | "));
  // Batch material 4 − 1 on the floor, plus the MR shortage 2 (needed now).
  assert.equal(rm1.grossRequirement, 5);
  assert.deepEqual(rm1.pegging.map((p) => [p.source, p.ref, p.qty]).sort(), [["REQUIREMENT", "MR-1 shortage", 2], ["WIP", "JC-2 / PB-1", 3]]);
  assert.equal(rm1.requiredDate, RUN, "a past requirement is needed on the run date");
  assert.equal(parsePegging(JSON.stringify(rm1.pegging)).length, 2, "stored pegging with the new source parses back");

  // WIP switched off: no work-order need (nor floor stock), MR shortages stay.
  const noWip = computeMrp({ ...input, options: { ...input.options, includeWip: false } });
  assert.equal(noWip.lines.some((l) => l.itemId === RM2), false);
  assert.equal(noWip.lines.find((l) => l.itemId === RM1)!.grossRequirement, 2);

  // BOM depth is capped at 10 levels below the demand item.
  assert.equal(MRP_MAX_LEVELS, 10);
  const chain = Array.from({ length: 13 }, (_, i) => item(100 + i, `L${String(i).padStart(2, "0")}`, i === 12 ? "RAW_MATERIAL" : "SEMI_FINISHED"));
  const deep = computeMrp(base({
    items: chain,
    boms: chain.slice(0, 12).map((it, i) => ({ id: 200 + i, code: `BOM-${it.code}`, itemId: it.id, bomType: "MANUFACTURE" as const, lines: [{ itemId: 101 + i, qtyPerUnit: 1, scrapPct: 0, vendorId: null, rate: null }] })),
    demands: [{ itemId: 100, qty: 1, date: RUN, source: "MANUAL", ref: "Manual line 1" }],
  }));
  assert.equal(Math.max(...deep.lines.map((l) => l.level)), 10);
  assert.ok(deep.warnings.some((w) => /deeper than 10 levels/.test(w)), deep.warnings.join(" | "));
});

it("MRP run (DB): nettable stores, held lots, reservations, floor stock, MR shortages, delivery dates, project scope and the stale-plan guard", async () => {
  const db = await testDb();
  const { prisma } = db;
  {
    const mrp = await import("../src/server/api/mrp");
    const { todayISO } = await import("../src/lib/format");
    const { addDaysIso } = await import("../src/lib/mrp");
    const today = todayISO();
    const YY = today.slice(2, 4);
    const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
    const mk = async (email: string, role: string): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role: role as never } });
      return { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: null };
    };
    const admin = await mk("admin@plan-r3.test", "ADMIN");
    const dh = await mk("dh@plan-r3.test", "DEPARTMENT_HEAD");

    const nos = await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
    const whMain = await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
    const whBay = await prisma.warehouse.create({ data: { code: "WH-BAY", name: "Assembly bay" } });
    const whQc = await prisma.warehouse.create({ data: { code: "WH-QC", name: "QC hold" } });
    const customer = await prisma.party.create({ data: { code: "C-0101", name: "Sahyadri Pumps Pvt Ltd", type: "CUSTOMER" } });
    const mkItem = (code: string, data: Record<string, unknown>) => prisma.item.create({ data: { code, name: code, uomId: nos.id, ...data } as never });
    const fg = await mkItem("FG-PUMP", { type: "FINISHED", leadTimeDays: 0, standardCost: 900 });
    const rm = await mkItem("RM-BAR", { type: "RAW_MATERIAL", purchaseRate: 10 });
    const svc = await mkItem("SVC-COAT", { type: "SERVICE" });
    const bom = await prisma.bom.create({
      data: { code: "BOM-PUMP", name: "Pump", finishedItemId: fg.id, items: { create: [{ itemId: rm.id, qty: 2, sequence: 1 }, { itemId: svc.id, qty: 1, sequence: 2 }] } },
    });

    const ledger = (itemId: number, warehouseId: number, qty: number) =>
      prisma.stockLedger.create({ data: { itemId, warehouseId, date: day(today), refType: "OPENING", qtyIn: qty, qtyOut: 0, balance: qty } });
    await ledger(rm.id, whMain.id, 14);
    await ledger(rm.id, whBay.id, 1); // on the shop floor: not available
    await ledger(rm.id, whQc.id, 5); // QC hold: not available
    const lot = await prisma.inventoryLot.create({ data: { lotNo: "Q-0001", itemId: rm.id, warehouseId: whMain.id, status: "QUARANTINE", sourceType: "OPENING", qtyReceived: 2, qtyAvailable: 2 } });
    await prisma.lotMovement.create({ data: { itemId: rm.id, lotId: lot.id, warehouseId: whMain.id, date: day(today), refType: "OPENING", qtyIn: 2 } });

    const so1 = await prisma.salesOrder.create({
      data: {
        number: `SO-${YY}-00001`, date: day(today), deliveryDate: day(addDaysIso(today, 12)), partyId: customer.id, status: "CONFIRMED",
        lines: { create: [{ itemId: fg.id, description: "Pump", qty: 5, rate: 1500 }] },
      },
    });
    await prisma.salesOrder.create({
      data: { number: `SO-${YY}-00002`, date: day(today), partyId: customer.id, status: "CONFIRMED", lines: { create: [{ itemId: fg.id, description: "Pump", qty: 3, rate: 1500 }] } },
    });
    const prj1 = await prisma.project.create({ data: { code: `PRJ-${YY}-00001`, name: "Pump house", salesOrderId: so1.id, status: "ACTIVE" } });
    const prj2 = await prisma.project.create({ data: { code: `PRJ-${YY}-00002`, name: "Spares", status: "ACTIVE" } });
    const prj3 = await prisma.project.create({ data: { code: `PRJ-${YY}-00003`, name: "Dropped", status: "CANCELLED" } });

    const jcA = await prisma.jobcard.create({
      data: { number: `JC-${YY}-00901`, date: day(today), startDate: day(today), itemId: fg.id, itemDescription: "Pump", qtyOrdered: 2, qtyProduced: 0, status: "IN_PROGRESS", bomId: bom.id },
    });
    await prisma.issueSlip.create({
      data: {
        number: `IS-${YY}-00901`, date: day(today), warehouseId: whMain.id, bay: "BAY-01", jobcardId: jcA.id, status: "ISSUED",
        lines: { create: [{ itemId: rm.id, qty: 1.5, qtyConsumed: 0.5 }] },
      },
    });
    await prisma.materialRequirement.create({
      data: { number: `MR-${YY}-00901`, date: day(today), source: "MANUAL", status: "OPEN", qty: 1, lines: { create: [{ itemId: rm.id, requiredQty: 2, shortQty: 2 }] } },
    });
    await prisma.stockReservation.create({ data: { itemId: rm.id, warehouseId: whMain.id, qty: 4, refType: "MANUAL", refId: 1, notes: "Held for a trial" } });
    await prisma.stockReservation.create({ data: { itemId: rm.id, qty: 3, refType: "JOBCARD", refId: jcA.id } });
    await prisma.stockReservation.create({ data: { itemId: rm.id, qty: 5, refType: "PROJECT", refId: prj1.id, projectId: prj1.id } });
    await prisma.stockReservation.create({ data: { itemId: rm.id, qty: 9, consumedQty: 9, refType: "MANUAL", refId: 2 } }); // fully consumed: ignored

    /* ── validation ── */
    rejected(await call(mrp.createMrpRun({ warehouseIds: [whBay.id] }, admin)), 422, /WH-BAY: shop-floor, QC-hold and rejection stock is not available for planning/);
    rejected(await call(mrp.createMrpRun({ projectId: 999999 }, admin)), 404, /Project not found/);
    rejected(await call(mrp.createMrpRun({ projectId: prj3.id }, admin)), 409, /cancelled — there is nothing left to plan/);
    assert.equal(await prisma.mrpRun.count(), 0);
    assert.deepEqual((await mrp.mrpFormOptions()).warehouses.map((w) => w.code), ["WH-MAIN"], "only available stores are offered");
    assert.ok((await mrp.mrpProjectOptions()).every((p) => p.id !== prj3.id));

    /* ── run A: company-wide ── */
    const a = ok(await call(mrp.createMrpRun({ horizonDays: 30 }, admin)));
    const runA = await prisma.mrpRun.findUniqueOrThrow({ where: { id: a.id }, include: { lines: true, demands: true } });
    assert.equal(runA.projectId, null);
    const lineA = (itemId: number) => runA.lines.find((l) => l.itemId === itemId)!;
    // FG: 5 (due on SO-1's delivery date) + 3 (SO-2, no delivery date: due on its order date); 2 in work.
    assert.deepEqual([Number(lineA(fg.id).grossRequirement), Number(lineA(fg.id).wipQty), Number(lineA(fg.id).plannedQty)], [8, 2, 6]);
    const so1Demand = runA.demands.find((d) => d.salesOrderId === so1.id)!;
    assert.equal(so1Demand.requiredDate.toISOString().slice(0, 10), addDaysIso(today, 12), "an order is due on its delivery date");
    assert.equal(runA.demands.find((d) => d.salesOrderId !== so1.id)!.requiredDate.toISOString().slice(0, 10), today);
    // RM: 12 for the planned pumps + JC-A's 4 less the 1 still on its bay + MR-1's shortage 2 = 17.
    // Counted: WH-MAIN 14 less the quarantined lot 2 = 12; the manual hold 4 is netted, the
    // work order's 3 and the project's 5 cover their own demand.
    const rmA = lineA(rm.id);
    assert.deepEqual(
      [Number(rmA.grossRequirement), Number(rmA.reservedQty), Number(rmA.onHand), Number(rmA.netRequirement), Number(rmA.plannedQty)],
      [17, 4, 8, 9, 9],
    );
    assert.match(rmA.remarks ?? "", /4 reserved for other demand \(Manual hold #1 4\)/);
    assert.match(rmA.remarks ?? "", new RegExp(`8 reserved for this demand \\(PRJ-${YY}-00001 5, JC-${YY}-00901 3\\)`));
    assert.match(rmA.remarks ?? "", /2 in held lots/);
    assert.match(rmA.remarks ?? "", /1 already issued to the shop floor/);
    const rmPegs = JSON.parse(rmA.pegging ?? "[]") as { source: string; ref: string; qty: number }[];
    assert.deepEqual([...new Set(rmPegs.map((p) => p.source))].sort(), ["PARENT", "REQUIREMENT", "WIP"]);
    assert.deepEqual(rmPegs.filter((p) => p.source === "WIP").map((p) => p.qty), [3]);
    assert.equal(runA.lines.some((l) => l.itemId === svc.id), false, "a service item gets no action");
    assert.match(runA.notes ?? "", /Service items are not planned: SVC-COAT/);
    const calc = await prisma.auditLog.findFirstOrThrow({ where: { entity: "MrpRun", entityId: runA.id, action: "CALCULATE" } });
    assert.match(calc.details ?? "", /"reservedNetted":4/);

    const viewA = await mrp.getMrpRunDetail(runA.id, admin);
    assert.equal(viewA!.lines.find((l) => l.itemId === rm.id)!.reservedQty, 4);
    assert.equal(viewA!.reservedNetted, 4);
    const dhView = await mrp.getMrpRunDetail(runA.id, dh);
    assert.equal(dhView!.lines.find((l) => l.itemId === rm.id)!.reservedQty, null, "stock figures need stock read");

    /* ── run P: project PRJ-1 (its sales order only; its own hold covers it) ── */
    const p = ok(await call(mrp.createMrpRun({ projectId: prj1.id }, admin)));
    const runP = await prisma.mrpRun.findUniqueOrThrow({ where: { id: p.id }, include: { lines: true, demands: true } });
    assert.deepEqual([runP.projectId, runP.includeMinStock, runP.includeForecast], [prj1.id, false, false]);
    assert.match(runP.notes ?? "", new RegExp(`Project plan for PRJ-${YY}-00001: company-wide demand \\(min stock\\) was left out`));
    assert.deepEqual(runP.demands.map((d) => [d.salesOrderId, Number(d.qty)]), [[so1.id, 5]]);
    const fgP = runP.lines.find((l) => l.itemId === fg.id)!;
    const rmP = runP.lines.find((l) => l.itemId === rm.id)!;
    assert.deepEqual([Number(fgP.wipQty), Number(fgP.plannedQty)], [0, 5], "work orders of other demand are not the project's supply");
    // RM 10; the manual hold and JC-A's reservation belong to other demand (7); PRJ-1's 5 covers it.
    assert.deepEqual([Number(rmP.grossRequirement), Number(rmP.reservedQty), Number(rmP.onHand), Number(rmP.plannedQty)], [10, 7, 5, 5]);

    /* ── run Q: project PRJ-2 (manual demand) ── */
    const q = ok(await call(mrp.createMrpRun({ projectId: prj2.id, includeSalesOrders: false, includeMinStock: false, manualLines: [{ itemId: fg.id, qty: 1, date: today }] }, admin)));
    const runQ = await prisma.mrpRun.findUniqueOrThrow({ where: { id: q.id }, include: { lines: true } });
    assert.deepEqual(runQ.lines.filter((l) => l.itemId === rm.id).map((l) => [Number(l.reservedQty), Number(l.onHand), Number(l.plannedQty)]), [[12, 0, 2]]);

    /* ── stale-plan guard: overlapping scopes only ── */
    rejected(await call(mrp.convertPurchaseLines(runA.id, { lineIds: [rmA.id] }, admin)), 409, new RegExp(`A newer plan MRP-${YY}-00003 exists`));
    assert.equal((await mrp.getMrpRunDetail(runA.id, admin))!.newerRun?.number, `MRP-${YY}-00003`);
    assert.equal((await mrp.getMrpRunDetail(runP.id, admin))!.newerRun, null, "a newer plan of another project does not overlap");
    const conv = ok(await call(mrp.convertPurchaseLines(runP.id, { lineIds: [rmP.id] }, admin)));
    const req = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: conv.requisitionId }, include: { lines: true } });
    assert.deepEqual([req.status, req.source, req.projectId], ["DRAFT", "MRP", prj1.id]);
    assert.match(req.purpose ?? "", new RegExp(`MRP MRP-${YY}-00002 — planned purchase for project PRJ-${YY}-00001`));
    assert.deepEqual(req.lines.map((l) => [l.itemId, Number(l.qty)]), [[rm.id, 5]]);
    const made = ok(await call(mrp.convertMakeLines(runP.id, { lineIds: [fgP.id] }, admin)));
    assert.equal(made.jobcards.length, 1, JSON.stringify(made));
    const jc = await prisma.jobcard.findUniqueOrThrow({ where: { id: made.jobcards[0].jobcardId } });
    assert.deepEqual([jc.projectId, jc.bomId, Number(jc.qtyOrdered)], [prj1.id, bom.id, 5]);
    const cp = await prisma.auditLog.findFirstOrThrow({ where: { entity: "PurchaseRequisition", entityId: req.id, action: "CREATE" } });
    assert.match(cp.details ?? "", /"source":"MRP"/);

    // A newer company-wide plan overlaps every project plan.
    ok(await call(mrp.createMrpRun({}, admin)));
    const rmQ = runQ.lines.find((l) => l.itemId === rm.id)!;
    rejected(await call(mrp.convertPurchaseLines(runQ.id, { lineIds: [rmQ.id] }, admin)), 409, new RegExp(`A newer plan MRP-${YY}-00004 exists`));

    // The new requisition (draft) is not supply yet; the project's own work order now is.
    const again = ok(await call(mrp.createMrpRun({ projectId: prj1.id }, admin)));
    const runP2 = await prisma.mrpRun.findUniqueOrThrow({ where: { id: again.id }, include: { lines: true } });
    assert.equal(Number(runP2.lines.find((l) => l.itemId === fg.id)!.wipQty), 5);
    assert.equal(Number(runP2.lines.find((l) => l.itemId === fg.id)!.plannedQty), 0);
    assert.equal((await mrp.mrpRunDefaults(runP2.id)).projectId, prj1.id, "a re-run keeps the project");
  }
});

it("RFQ award: PO lines claim requisition lines; partial awards keep the requisition open; requireIndentForPo", async () => {
  const db = await testDb();
  const { prisma } = db;
  {
    const api = await import("../src/server/api/rfqs");
    const { todayISO } = await import("../src/lib/format");
    const { addDays } = await import("../src/lib/rfq");
    const today = todayISO();
    const YY = today.slice(2, 4);
    const day = (n: number) => addDays(today, n);
    const at = (n: number) => new Date(`${day(n)}T00:00:00.000Z`);
    const mkUser = async (email: string, role: SessionUser["role"]): Promise<SessionUser> => {
      const u = await prisma.user.create({ data: { email, name: email.split("@")[0], passwordHash: "x", role } });
      return { id: u.id, email: u.email, name: u.name, role, departmentId: null };
    };
    const staff = await mkUser("staff@award-r3.test", "STAFF");
    const pe = await mkUser("pe@award-r3.test", "PROJECT_ENGINEER");
    const company = await prisma.company.create({ data: { name: "Krishna Valley Engineering", gstin: "27AAAAA0000A1Z5", stateCode: 27 } });
    const alpha = await prisma.party.create({ data: { code: "S-0101", name: "Bhima Rolling Mills", type: "SUPPLIER" } });
    const mkItem = (code: string, name: string) => prisma.item.create({ data: { code, name, gstRate: 18 } });
    const rod = await mkItem("RM-ROD", "MS round rod");
    const plate = await mkItem("RM-PLATE", "MS plate");
    const gasket = await mkItem("HW-GASKET", "Gasket");
    let reqNo = 0;
    const mkReq = (lines: { itemId: number; qty: number }[]) =>
      prisma.purchaseRequisition.create({
        data: { number: `REQ-${YY}-${String(900 + ++reqNo).padStart(5, "0")}`, date: at(-2), status: "APPROVED", requestedById: pe.id, lines: { create: lines } },
        include: { lines: { orderBy: { id: "asc" } } },
      });
    const rfqFor = async (requisitionId: number, lines: Record<string, unknown>[], quoteLines: (rfqLineId: number, i: number) => Record<string, unknown>) => {
      const r = ok(await call(api.createRfq({ dueDate: day(5), requisitionId, supplierIds: [alpha.id], lines }, staff)));
      ok(await call(api.sendRfq(r.id, {}, staff)));
      const ids = (await api.loadRfq(r.id))!.lines.map((l) => l.id);
      const quote = ok(await call(api.createSupplierQuote({ rfqId: r.id, partyId: alpha.id, validUntil: day(30), lines: ids.map(quoteLines) }, staff)));
      return { id: r.id as number, lines: ids, quoteId: quote.id as number };
    };
    const poOf = async (id: number) => prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { id: "asc" } } } });

    /* ── 1. partial award: the line is ordered in part, the requisition stays approved ── */
    const reqA = await mkReq([{ itemId: rod.id, qty: 10 }, { itemId: plate.id, qty: 4 }]);
    const rA = await rfqFor(reqA.id, reqA.lines.map((l) => ({ requisitionLineId: l.id, qty: Number(l.qty) })), (rfqLineId) => ({ rfqLineId, rate: 50 }));
    const partial = ok(await call(api.awardRfq(rA.id, { picks: [{ rfqLineId: rA.lines[0], quoteId: rA.quoteId, qty: 6 }], reason: "Plates are bought locally this month" }, staff)));
    assert.equal(partial.purchaseOrders.length, 1);
    assert.equal(partial.requisitionOrdered, false, "6 of 10 rods are on order: the requisition is not fully ordered");
    const poA = await poOf(partial.purchaseOrders[0].id);
    assert.deepEqual(poA.lines.map((l) => [l.itemId, Number(l.qty), l.requisitionLineId]), [[rod.id, 6, reqA.lines[0].id]]);
    const reqAfterA = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: reqA.id }, include: { lines: { orderBy: { id: "asc" } } } });
    assert.equal(reqAfterA.status, "APPROVED");
    assert.deepEqual(reqAfterA.lines.map((l) => Number(l.orderedQty)), [6, 0]);

    /* ── 2. an award above the indent (supplier MOQ): the extra goes on its own unlinked line ── */
    const reqB = await mkReq([{ itemId: rod.id, qty: 10 }]);
    const rB = await rfqFor(reqB.id, [{ requisitionLineId: reqB.lines[0].id, qty: 10 }], (rfqLineId) => ({ rfqLineId, rate: 40, moq: 12 }));
    const overB = ok(await call(api.awardRfq(rB.id, { picks: [{ rfqLineId: rB.lines[0], quoteId: rB.quoteId, qty: 12 }] }, staff)));
    assert.equal(overB.requisitionOrdered, true);
    const poB = await poOf(overB.purchaseOrders[0].id);
    assert.deepEqual(poB.lines.map((l) => [l.itemId, Number(l.qty), l.requisitionLineId]), [[rod.id, 10, reqB.lines[0].id], [rod.id, 2, null]]);
    assert.match(poB.lines[1].description, /above the requisition quantity/);
    const reqAfterB = await prisma.purchaseRequisition.findUniqueOrThrow({ where: { id: reqB.id }, include: { lines: true } });
    assert.deepEqual([reqAfterB.status, Number(reqAfterB.lines[0].orderedQty), reqAfterB.purchaseOrderId], ["ORDERED", 10, poB.id]);

    /* ── 3. Company.requireIndentForPo: an award buys indent lines only, within what is left ── */
    await prisma.company.update({ where: { id: company.id }, data: { requireIndentForPo: true } });
    const reqC = await mkReq([{ itemId: rod.id, qty: 5 }]);
    const rC = await rfqFor(
      reqC.id,
      [{ requisitionLineId: reqC.lines[0].id, qty: 5 }, { itemId: gasket.id, qty: 4 }],
      (rfqLineId, i) => ({ rfqLineId, rate: i === 0 ? 30 : 5, qty: i === 0 ? 6 : 4 }),
    );
    rejected(
      await call(api.awardRfq(rC.id, { picks: [{ rfqLineId: rC.lines[0], quoteId: rC.quoteId, qty: 5 }, { rfqLineId: rC.lines[1], quoteId: rC.quoteId }] }, staff)),
      422,
      /Company policy: purchase orders are raised from approved indents — line 2 is not on a requisition/,
    );
    rejected(
      await call(api.awardRfq(rC.id, { picks: [{ rfqLineId: rC.lines[0], quoteId: rC.quoteId, qty: 6 }] }, staff)),
      422,
      new RegExp(`line 1 awards 6 but only 5 is left on requisition REQ-${YY}-00903`),
    );
    assert.equal((await api.loadRfq(rC.id))!.status, "QUOTED", "a refused award records nothing");
    const okC = ok(await call(api.awardRfq(rC.id, { picks: [{ rfqLineId: rC.lines[0], quoteId: rC.quoteId, qty: 5 }] }, staff)));
    assert.deepEqual(okC.failed, []);
    assert.equal(okC.requisitionOrdered, true);
    const poC = await poOf(okC.purchaseOrders[0].id);
    assert.deepEqual(poC.lines.map((l) => [l.itemId, Number(l.qty), l.requisitionLineId]), [[rod.id, 5, reqC.lines[0].id]]);
    const conv = await prisma.auditLog.findFirstOrThrow({ where: { entity: "PurchaseRequisition", entityId: reqC.id, action: "CONVERT" } });
    assert.match(conv.details ?? "", new RegExp(poC.number));
    const awardAudit = await prisma.auditLog.findFirstOrThrow({ where: { entity: "Rfq", entityId: rC.id, action: "AWARD" }, orderBy: { id: "desc" } });
    assert.match(awardAudit.details ?? "", /"picks":\[\{"line":1,/);

    /* ── 4. (review) a project's requisition: the award PO is booked to the project ── */
    const prj = await prisma.project.create({ data: { code: `PRJ-${YY}-00911`, name: "Boiler retrofit", status: "ACTIVE" } });
    const reqD = await prisma.purchaseRequisition.create({
      data: {
        number: `REQ-${YY}-00911`, date: at(-1), status: "APPROVED", requestedById: pe.id, projectId: prj.id,
        lines: { create: [{ itemId: plate.id, qty: 3 }] },
      },
      include: { lines: true },
    });
    const rD = await rfqFor(reqD.id, [{ requisitionLineId: reqD.lines[0].id, qty: 3 }], (rfqLineId) => ({ rfqLineId, rate: 90 }));
    const okD = ok(await call(api.awardRfq(rD.id, { picks: [{ rfqLineId: rD.lines[0], quoteId: rD.quoteId }] }, staff)));
    assert.equal(okD.requisitionOrdered, true);
    const poD = await poOf(okD.purchaseOrders[0].id);
    assert.deepEqual([poD.projectId, poD.lines.map((l) => [Number(l.qty), l.requisitionLineId])], [prj.id, [[3, reqD.lines[0].id]]]);
  }
});

it("MRP run (DB, review): delivery date as an IST day, umbrella project hold vs the order's own reservation, project gate on convert", async () => {
  const db = await testDb();
  const { prisma } = db;
  {
    const mrp = await import("../src/server/api/mrp");
    const { todayISO } = await import("../src/lib/format");
    const { addDaysIso } = await import("../src/lib/mrp");
    const today = todayISO();
    const YY = today.slice(2, 4);
    const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
    const u = await prisma.user.create({ data: { email: "admin2@plan-r3.test", name: "admin2", passwordHash: "x", role: "ADMIN" } });
    const admin: SessionUser = { id: u.id, email: u.email, name: u.name, role: u.role, departmentId: null };

    const uom = await prisma.uom.findFirst({ where: { code: "NOS" } }) ?? await prisma.uom.create({ data: { code: "NOS", name: "Numbers" } });
    const store = await prisma.warehouse.findFirst({ where: { code: "WH-MAIN" } }) ?? await prisma.warehouse.create({ data: { code: "WH-MAIN", name: "Main store" } });
    const customer = await prisma.party.create({ data: { code: "C-0102", name: "Godavari Agro Works", type: "CUSTOMER" } });
    const skid = await prisma.item.create({ data: { code: "FG-SKID", name: "Pump skid", uomId: uom.id, type: "FINISHED", leadTimeDays: 0 } });
    const pipe = await prisma.item.create({ data: { code: "RM-PIPE", name: "MS pipe", uomId: uom.id, type: "RAW_MATERIAL", purchaseRate: 120 } });
    const bom = await prisma.bom.create({ data: { code: "BOM-SKID", name: "Skid", finishedItemId: skid.id, items: { create: [{ itemId: pipe.id, qty: 2, sequence: 1 }] } } });
    await prisma.stockLedger.create({ data: { itemId: pipe.id, warehouseId: store.id, date: day(today), refType: "OPENING", qtyIn: 10, qtyOut: 0, balance: 10 } });

    // Promised for the IST day after today + 5 (20:00 UTC is 01:30 IST the next day).
    const so = await prisma.salesOrder.create({
      data: {
        number: `SO-${YY}-00903`, date: day(today), deliveryDate: new Date(`${addDaysIso(today, 5)}T20:00:00.000Z`), partyId: customer.id, status: "CONFIRMED",
        lines: { create: [{ itemId: pipe.id, description: "Pipe spares", qty: 4, rate: 300 }] },
      },
    });
    const prj = await prisma.project.create({ data: { code: `PRJ-${YY}-00904`, name: "Irrigation skids", salesOrderId: so.id, status: "ACTIVE" } });
    await prisma.jobcard.create({
      data: {
        number: `JC-${YY}-00904`, date: day(today), startDate: day(addDaysIso(today, 10)), itemId: skid.id, itemDescription: "Skid",
        qtyOrdered: 3, qtyProduced: 0, status: "IN_PROGRESS", bomId: bom.id, projectId: prj.id,
      },
    });
    await prisma.stockReservation.create({ data: { itemId: pipe.id, qty: 6, refType: "PROJECT", refId: prj.id, projectId: prj.id } });
    await prisma.stockReservation.create({ data: { itemId: pipe.id, qty: 4, refType: "SALES_ORDER", refId: so.id, projectId: prj.id } });
    // A make-to-order work order (no project) on another order's line: pipe reserved for that order covers it.
    const so2 = await prisma.salesOrder.create({
      data: {
        number: `SO-${YY}-00904`, date: day(today), partyId: customer.id, status: "CONFIRMED",
        lines: { create: [{ itemId: skid.id, description: "Skid", qty: 2, rate: 90000 }] },
      },
      include: { lines: true },
    });
    await prisma.jobcard.create({
      data: {
        number: `JC-${YY}-00905`, date: day(today), startDate: day(today), itemId: skid.id, itemDescription: "Skid",
        qtyOrdered: 2, qtyProduced: 0, status: "IN_PROGRESS", bomId: bom.id, salesOrderLineId: so2.lines[0].id,
      },
    });
    await prisma.stockReservation.create({ data: { itemId: pipe.id, qty: 4, refType: "SALES_ORDER", refId: so2.id } });
    await prisma.stockLedger.create({ data: { itemId: pipe.id, warehouseId: store.id, date: day(today), refType: "OPENING", qtyIn: 4, qtyOut: 0, balance: 14 } });

    /* ── project plan with one extra manual need: the order and the work order are covered by their holds ── */
    const p = ok(await call(mrp.createMrpRun({ projectId: prj.id, includeMinStock: false, manualLines: [{ itemId: pipe.id, qty: 5, date: addDaysIso(today, 1) }] }, admin)));
    const runP = await prisma.mrpRun.findUniqueOrThrow({ where: { id: p.id }, include: { lines: true, demands: true } });
    const soDemand = runP.demands.find((d) => d.salesOrderId === so.id)!;
    assert.equal(soDemand.requiredDate.toISOString().slice(0, 10), addDaysIso(today, 6), "the delivery date is taken as its IST day");
    const pipeP = runP.lines.find((l) => l.itemId === pipe.id)!;
    // 14 in stock less SO-00904's 4 (another order's work); the project's own 10 cover its order and work order.
    assert.deepEqual([Number(pipeP.grossRequirement), Number(pipeP.reservedQty), Number(pipeP.onHand), Number(pipeP.plannedQty)], [15, 4, 10, 5]);

    // The project went on hold after planning: nothing is ordered for it.
    await prisma.project.update({ where: { id: prj.id }, data: { status: "ON_HOLD" } });
    rejected(await call(mrp.convertPurchaseLines(runP.id, { lineIds: [pipeP.id] }, admin)), 409, new RegExp(`Project PRJ-${YY}-00904 is on hold`));
    assert.equal((await prisma.mrpLine.findUniqueOrThrow({ where: { id: pipeP.id } })).status, "OPEN");
    assert.equal(await prisma.purchaseRequisition.count({ where: { projectId: prj.id } }), 0);
    await prisma.project.update({ where: { id: prj.id }, data: { status: "ACTIVE" } });

    /* ── company-wide: no own reservation is netted (the project's umbrella hold sorts after the order's own) ── */
    const c = ok(await call(mrp.createMrpRun({ horizonDays: 30 }, admin)));
    const pipeC = (await prisma.mrpLine.findMany({ where: { runId: c.id, itemId: pipe.id } }))[0];
    // SO-00903 4 + the project's work order 6 + the make-to-order work order 4, all held for that demand.
    assert.deepEqual(
      [Number(pipeC.grossRequirement), Number(pipeC.reservedQty), Number(pipeC.onHand), Number(pipeC.netRequirement)],
      [14, 0, 14, 0],
      pipeC.remarks ?? "",
    );
    assert.match(pipeC.remarks ?? "", new RegExp(`14 reserved for this demand \\(PRJ-${YY}-00904 6, SO-${YY}-00903 4, SO-${YY}-00904 4\\)`));
    const cancelAudit = await prisma.auditLog.count({ where: { entity: "MrpRun", entityId: c.id } });
    assert.ok(cancelAudit >= 2, "create and calculate are audited");
    ok(await call(mrp.cancelRun(c.id, { reason: "Review check" }, admin)));
    const cancel = await prisma.auditLog.findFirstOrThrow({ where: { entity: "MrpRun", entityId: c.id, action: "CANCEL" } });
    assert.match(cancel.details ?? "", /"reason":"Review check"/);
  }
});
